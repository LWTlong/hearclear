import { app, dialog, safeStorage, type BrowserWindow } from 'electron'
import { existsSync, readFileSync } from 'node:fs'
import { readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { assetShelf } from './creation.mts'
import { siteLogins } from './site-logins'
import { verify } from './runtime'
import { modelFiles, domains, effectiveRules, endpointUrl, validateRules, type Preferences, type Rule, type Settings } from '../shared/terms.mjs'
import { configureTranslation } from './translator'

export function settingsStore(window: BrowserWindow) {
  const db = new DatabaseSync(join(app.getPath('userData'), 'preferences.db'))
  db.exec('CREATE TABLE IF NOT EXISTS preferences (id INTEGER PRIMARY KEY, data TEXT NOT NULL, secret BLOB)')
  window.once('closed', () => db.close())
  const defaults = validateRules(domains.flatMap(domain => {
    const pack = JSON.parse(readFileSync(join(app.getAppPath(), `resources/glossaries/${domain}/en-zh-Hans.json`), 'utf8'))
    return pack.entries.map((entry: Rule) => ({ ...entry, domain, language: pack.sourceLang, enabled: true }))
  }))
  const paths = { small: process.env.HEARCLEAR_WHISPER_MODEL, turbo: process.env.HEARCLEAR_WHISPER_TURBO }
  db.exec('CREATE TABLE IF NOT EXISTS model_paths (name TEXT PRIMARY KEY, path TEXT NOT NULL)')
  for (const { name, path } of db.prepare('SELECT name, path FROM model_paths').all()) {
    if ((name === 'small' || name === 'turbo') && typeof path === 'string' && /^[a-z]:[\\/]/i.test(path) && existsSync(path)) paths[name] = path
  }
  const available = Object.entries(paths).filter(([, path]) => path && existsSync(path)).map(([name]) => name)
  const row = db.prepare('SELECT data, secret FROM preferences WHERE id=1').get()
  let prefs: Preferences = { domains: [], rules: [], model: 'small', provider: 'local', endpoint: '', modelId: '' }
  let secret = ''
  if (row && typeof row.data === 'string') {
    try {
      const data = JSON.parse(row.data)
      prefs = { ...validate(data), provider: 'local' }
      if (row.secret instanceof Uint8Array) secret = safeStorage.decryptString(Buffer.from(row.secret))
    } catch { secret = '' }
  }
  function validate(input: Preferences): Preferences {
    const { model, provider, endpoint, modelId } = input
    if (!['small', 'turbo'].includes(model) || !['local', 'remote'].includes(provider) ||
      !Array.isArray(input.domains) || input.domains.length > domains.length || input.domains.some(d => !domains.includes(d)) ||
      typeof endpoint !== 'string' || endpoint.length > 1024 || typeof modelId !== 'string' || modelId.length > 150) throw Error('Invalid settings')
    if (endpoint) endpointUrl(endpoint)
    if (provider === 'remote' && (!endpoint || !modelId.trim())) throw Error('Missing service')
    return { model, provider, cpu: input.cpu === true, domains: [...new Set(input.domains)], rules: validateRules(input.rules), endpoint, modelId: modelId.trim() }
  }
  function apply() {
    const model = paths[prefs.model]
    process.env.HEARCLEAR_CPU = prefs.cpu ? '1' : '0'
    if (paths.turbo) process.env.HEARCLEAR_WHISPER_TURBO = paths.turbo
    if (model) process.env.HEARCLEAR_WHISPER_MODEL = model
    else delete process.env.HEARCLEAR_WHISPER_MODEL
    configureTranslation(effectiveRules(defaults, prefs), prefs.provider === 'remote'
      ? { url: endpointUrl(prefs.endpoint), model: prefs.modelId, secret } : undefined)
  }
  apply()
  return {
    logins: siteLogins(db),
    cast: assetShelf(db),
    get remoteHost() { return prefs.provider === 'remote' ? new URL(prefs.endpoint).host : undefined },
    get(): Settings { return { ...prefs, defaults, available, hasKey: !!secret } },
    save(input: Preferences, key: string) {
      const next = validate(input)
      if (typeof key !== 'string' || key.length > 4096 || /[\r\n]/.test(key)) throw Error('Invalid key')
      if (next.model !== prefs.model && !available.includes(next.model)) throw Error('Missing model')
      const nextKey = key.trim() || (next.endpoint === prefs.endpoint ? secret : '')
      const encrypted = nextKey && safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(nextKey) : null
      db.prepare('INSERT OR REPLACE INTO preferences VALUES (1, ?, ?)').run(JSON.stringify({ ...next, provider: 'local' }), encrypted)
      const changedModel = prefs.model !== next.model || !!prefs.cpu !== !!next.cpu || paths[next.model] !== process.env.HEARCLEAR_WHISPER_MODEL
      prefs = next
      secret = nextKey
      apply()
      return changedModel
    },
    async chooseModel(name: 'small' | 'turbo') {
      if (name !== 'small' && name !== 'turbo') throw Error('Unknown model')
      const { filePaths } = await dialog.showOpenDialog(window, { title: '选择已有 Whisper 模型', properties: ['openFile'], filters: [{ name: 'Whisper GGML', extensions: ['bin'] }] })
      const path = filePaths[0]
      if (!path) return false
      if (!/^[a-z]:[\\/].+\.bin$/i.test(path) || (await stat(path)).size !== modelFiles[name].size) throw Error('Invalid model file')
      await verify(path, modelFiles[name].sha, AbortSignal.timeout(30000))
      db.prepare('INSERT OR REPLACE INTO model_paths VALUES (?, ?)').run(name, path)
      paths[name] = path
      if (!available.includes(name)) available.push(name)
      return true
    },
    async importRules() {
      const { filePaths } = await dialog.showOpenDialog(window, { properties: ['openFile'], filters: [{ name: '术语库', extensions: ['json'] }] })
      const path = filePaths[0]
      if (!path) return null
      const info = await stat(path)
      if (!info.isFile() || info.size > 1024 * 1024) throw Error('Invalid file')
      const data = JSON.parse(await readFile(path, 'utf8'))
      if (data.schemaVersion !== 1) throw Error('Invalid version')
      return validateRules(data.rules)
    },
    async exportRules(rules: Rule[]) {
      const data = JSON.stringify({ schemaVersion: 1, rules: validateRules(rules) }, null, 2)
      const { filePath } = await dialog.showSaveDialog(window, { defaultPath: 'HearClear-terms.json', filters: [{ name: '术语库', extensions: ['json'] }] })
      if (!filePath) return false
      await writeFile(filePath, data, { flag: 'wx' })
      return true
    }
  }
}
