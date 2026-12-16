export const domains = ['aws', 'frontend', 'ai', 'finance'] as const
export type Domain = typeof domains[number]
export type Rule = {
  id: string; domain: Domain | 'global'; language: 'en' | 'ja' | 'ko'
  source: string; target: string; mode: 'keep' | 'fixed' | 'context'
  caseSensitive: boolean; enabled: boolean; hint?: string
}
export type Preferences = {
  domains: Domain[]; rules: Rule[]; model: 'small' | 'turbo'; provider: 'local' | 'remote'
  endpoint: string; modelId: string; cpu?: boolean
}
export const modelFiles = {
  small: { size: 190085487, sha: 'ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb' },
  turbo: { size: 574041195, sha: '394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2' }
}
export type Settings = Preferences & { defaults: Rule[]; available: string[]; hasKey: boolean }

function text(value: unknown, max: number) {
  return typeof value === 'string' && value.trim() && value.length <= max && !/[\r\n\t⟦⟧]/.test(value)
}

export function validateRules(raw: unknown): Rule[] {
  if (!Array.isArray(raw) || raw.length > 1000) throw Error('Invalid glossary')
  const ids = new Set<string>()
  return raw.map(rule => {
    const { id, domain, language, source, target, mode, caseSensitive, enabled, hint } = rule
    if (!text(id, 80) || !/^[\w.-]+$/.test(id) || ids.has(id) || ![...domains, 'global'].includes(domain) || !['en','ja','ko'].includes(language) ||
      !text(source, 100) || !text(target, 150) || !['fixed','keep','context'].includes(mode) || typeof caseSensitive !== 'boolean' ||
      typeof enabled !== 'boolean' || (hint !== undefined && !text(hint, 200))) throw Error('Invalid glossary entry')
    ids.add(id)
    return { id, domain, language, source: source.trim(), target: target.trim(), mode, caseSensitive, enabled, hint }
  })
}

export function effectiveRules(defaults: Rule[], prefs: Pick<Preferences, 'domains' | 'rules'>) {
  const overridden = new Set(prefs.rules.map(r => r.id))
  return [...prefs.rules.filter(r => r.domain !== 'global'), ...prefs.rules.filter(r => r.domain === 'global'), ...defaults.filter(r => !overridden.has(r.id))]
    .filter(r => r.enabled && (r.domain === 'global' || prefs.domains.includes(r.domain)))
    .sort((a, b) => b.source.length - a.source.length)
}

export function protectTerms(input: string, rules: Rule[], language: string) {
  const values: string[] = []
  const hints = new Set<string>()
  const terms = rules.filter(r => r.language === language)
  const source = input.normalize('NFC')
  const protectedText = /https?:\/\/\S+|`[^`\n]+`|arn:[^\s]+|⟦[^⟧]*⟧/gy
  const word = /[\p{Script=Latin}\p{N}_]/u
  const token = (value: string) => `⟦T${values.push(value) - 1}⟧`
  let masked = ''
  for (let i = 0; i < source.length;) {
    protectedText.lastIndex = i
    const literal = protectedText.exec(source)?.[0]
    if (literal) { masked += token(literal); i += literal.length; continue }
    const rule = terms.find(r => {
      const key = r.source.normalize('NFC')
      const part = source.slice(i, i + key.length)
      if (r.caseSensitive ? key !== part : key.toLowerCase() !== part.toLowerCase()) return false
      return language !== 'en' || !(word.test(source[i - 1] ?? '') || word.test(source[i + key.length] ?? ''))
    })
    if (!rule) { masked += source[i++]; continue }
    const length = rule.source.normalize('NFC').length
    if (rule.mode === 'context') {
      hints.add(`${rule.source} → ${rule.target}（${rule.hint ?? '根据上下文判断'}）`)
      masked += source.slice(i, i + length)
    } else masked += token(rule.target)
    i += length
  }
  return {
    masked, hints: [...hints].join('，'),
    restore(result: string) {
      const seen = new Set<number>()
      const restored = result.replace(/⟦T(\d+)⟧/g, (_, index) => {
        const n = Number(index)
        if (seen.has(n) || n >= values.length) throw Error('Invalid term')
        seen.add(n)
        return values[n]
      })
      if (seen.size !== values.length || restored.length > 1500) throw Error('Missing term')
      return restored
    }
  }
}

export function endpointUrl(input: string) {
  const url = URL.parse(input)
  if (!url || url.username || url.password || url.search || url.hash || input.length > 1024 ||
    !(url.protocol === 'https:' || (url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)))) throw Error('Invalid endpoint')
  const path = url.pathname.replace(/\/+$/, '')
  url.pathname = path.endsWith('/chat/completions') ? path : `${path.endsWith('/v1') ? path : path + '/v1'}/chat/completions`
  return url.href
}
