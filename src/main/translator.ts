import { parseStoryboard, storyPrompt, type StoryBrief } from '../shared/story.mts'
import { ModelRuntime } from './runtime'
import { protectTerms, type Rule } from '../shared/terms.mjs'

export const translator = new ModelRuntime('translation')
type Service = { url: string; model: string; secret: string }
let terms: Rule[] = []
let remote: Service | undefined

export function configureTranslation(rules: Rule[], service?: Service) {
  terms = rules
  remote = service
}

async function complete(prompt: string, cancel: AbortSignal, service?: Service, local = translator, maxTokens = 384) {
  const body = JSON.stringify({
    messages: [{ role: 'user', content: prompt }],
    ...(service ? { model: service.model } : { temperature: 0.7, top_p: 0.6, top_k: 20 }),
    max_tokens: maxTokens, stream: false
  })
  if (!service) return local.post(body, cancel)
  const response = await fetch(service.url, {
    method: 'POST', redirect: 'error', signal: cancel, body,
    headers: { 'Content-Type': 'application/json', ...(service.secret && { Authorization: `Bearer ${service.secret}` }) }
  })
  if (!response.ok || !response.body) {
    await response.body?.cancel()
    throw Error(`Service ${response.status}`)
  }
  const parts = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.length
    if (size > 65536) throw Error('Service response too large')
    parts.push(chunk)
  }
  return JSON.parse(Buffer.concat(parts).toString())
}

export async function planStory(brief: StoryBrief, signal: AbortSignal) {
  const service = remote
  if (!service || new URL(service.url).host !== brief.host) throw Error('Provider changed')
  const response = await complete(storyPrompt(brief), signal, service, translator, 3072)
  return parseStoryboard(response.choices?.[0]?.message?.content, brief)
}

export async function translate(text: string, cancel: AbortSignal, language = 'en', local?: ModelRuntime, context = '') {
  cancel.throwIfAborted()
  const service = local ? undefined : remote
  const signal = service ? AbortSignal.any([cancel, AbortSignal.timeout(8000)]) : cancel
  const { masked, hints, restore } = protectTerms(text, terms, language)
  const prefix = (context && !service ? `前一句仅供理解，不要翻译或输出这句。${JSON.stringify(context)}\n` : '') +
    (hints ? `可参考以下术语，按语境选择译法。${hints}\n` : '')
  for (let attempt = 0; attempt < 2; attempt++) {
    const instruction = attempt ? '保留所有形如 ⟦T0⟧ 的标记，每个只出现一次。' : ''
    const response = await complete(`${prefix}${instruction}将以下文本翻译为简体中文，注意只需要输出翻译后的结果，不要额外解释：\n\n${masked}`, signal, service, local)
    const choice = response.choices?.[0]
    const result = choice?.message?.content
    if (choice?.finish_reason !== 'stop' || typeof result !== 'string' || !result.trim() || result.length > 1500) throw Error('Invalid translation')
    try { return restore(result.trim()) } catch { if (attempt) throw Error('Check terminology') }
  }
  throw Error('Invalid translation')
}
