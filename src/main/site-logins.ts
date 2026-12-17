import { safeStorage } from 'electron'
import type { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'

export function siteLogins(db: DatabaseSync) {
  db.exec('CREATE TABLE IF NOT EXISTS site_logins (site TEXT PRIMARY KEY, data BLOB NOT NULL)')
  const key = (origin: string) => createHash('sha256').update(origin).digest('hex')
  const available = () => process.platform === 'win32' && safeStorage.isEncryptionAvailable()
  return {
    available,
    has(origin: string) { return !!db.prepare('SELECT 1 FROM site_logins WHERE site=?').get(key(origin)) },
    save(origin: string, username: string, password: string) {
      if (!available() || typeof username !== 'string' || !username.trim() || username.length > 320 ||
        typeof password !== 'string' || !password || password.length > 4096 || /[\r\n\0]/.test(username + password)) throw Error('Invalid login')
      const data = safeStorage.encryptString(JSON.stringify({ origin, username: username.trim(), password }))
      db.prepare('INSERT OR REPLACE INTO site_logins VALUES (?, ?)').run(key(origin), data)
    },
    read(origin: string) {
      const data = db.prepare('SELECT data FROM site_logins WHERE site=?').get(key(origin))?.data
      if (!available() || !(data instanceof Uint8Array)) return
      const entry = JSON.parse(safeStorage.decryptString(Buffer.from(data)))
      if (entry.origin === origin && typeof entry.username === 'string' && typeof entry.password === 'string') {
        return { username: entry.username as string, password: entry.password as string }
      }
    },
    remove(origin: string) { db.prepare('DELETE FROM site_logins WHERE site=?').run(key(origin)) }
  }
}
