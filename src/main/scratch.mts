import { randomUUID } from 'node:crypto'
import { mkdir, open, readdir, statfs, unlink } from 'node:fs/promises'
import { join } from 'node:path'

const MiB = 1024 ** 2
export class QuotaManager {
  private global: number
  private session: number
  private used = 0
  private sessions = new Map<string, number>()
  constructor(global = 512 * MiB, session = 256 * MiB) {
    this.global = global
    this.session = session
  }
  reserve(id: string, bytes: number, freeBytes: number) {
    const current = this.sessions.get(id) ?? 0
    if (!Number.isSafeInteger(bytes) || bytes <= 0 || !Number.isFinite(freeBytes) || freeBytes - this.used - bytes < 2048 * MiB ||
        this.used + bytes > this.global || current + bytes > this.session) throw Error('Temporary storage limit')
    this.used += bytes
    this.sessions.set(id, current + bytes)
    let remaining = bytes
    const reduce = (size: number) => {
      this.used -= size
      remaining -= size
      const balance = this.sessions.get(id)! - size
      if (balance) this.sessions.set(id, balance)
      else this.sessions.delete(id)
    }
    return {
      commit(actual: number) {
        if (!Number.isSafeInteger(actual) || actual < 0 || actual > remaining) throw Error('Reservation exceeded')
        if (actual < remaining) reduce(remaining - actual)
      },
      release() { if (remaining) reduce(remaining) }
    }
  }
}

const quota = new QuotaManager()
export async function recoverScratch(directory: string) {
  await mkdir(directory, { recursive: true })
  for (const file of await readdir(directory, { withFileTypes: true })) {
    const match = /^hc-(\d+)-[0-9a-f-]{36}\.srt$/.exec(file.name)
    if (!file.isFile() || !match) continue
    try { process.kill(Number(match[1]), 0) } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') await unlink(join(directory, file.name)).catch(() => {})
    }
  }
}

export async function withSubtitleFile<T>(directory: string, id: string, text: string, run: (name: string) => Promise<T>) {
  const volume = await statfs(directory)
  const data = Buffer.from(text)
  const reservation = quota.reserve(id, data.length, volume.bavail * volume.bsize)
  const name = `hc-${process.pid}-${randomUUID()}.srt`
  const path = join(directory, name)
  const handle = await open(path, 'wx').catch(error => { reservation.release(); throw error })
  try {
    try { await handle.writeFile(data) } finally { await handle.close() }
    reservation.commit(data.length)
    return await run(name)
  } finally {
    await unlink(path).catch(error => { if (error.code !== 'ENOENT') throw error })
    reservation.release()
  }
}
