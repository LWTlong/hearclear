<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { modelFiles, domains, type Settings, type Rule } from '../shared/terms.mjs'

const api = window.browser
const data = ref<Settings>()
const key = ref('')
const webBytes = ref<number>()
const message = ref('')
defineProps<{ locked: boolean }>()
const busy = ref(false)
const previous = ref<Rule[]>()
const incoming = ref<Rule[]>()
const labels = { aws: 'AWS', frontend: '前端', ai: '人工智能', finance: '金融', global: '全局' }
const defaults = computed(() => data.value?.defaults.filter(r => !data.value?.rules.some(p => p.id === r.id)) ?? [])
const added = computed(() => incoming.value?.filter(r => !data.value?.rules.some(p => p.id === r.id ||
  (p.domain === r.domain && p.language === r.language && p.source.toLowerCase() === r.source.toLowerCase()))) ?? [])
async function run(action: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  message.value = ''
  try { await action() } catch (error) {
    const reason = String(error)
    message.value = /Service 40[13]/.test(reason) ? '身份验证失败，请检查密钥和模型权限。'
      : /Service 429/.test(reason) ? '服务请求受限，请检查配额或稍后重试。'
      : /Invalid endpoint|Missing service/.test(reason) ? '请填写 HTTPS 服务地址和模型 ID。本机服务也可用 HTTP。'
      : /Local job active/.test(reason) ? '请在整片翻译或导出结束后再保存设置。'
      : /Invalid model/.test(reason) ? '模型大小或校验值不符，请选择对应量化版本的原始文件。'
      : /EEXIST/.test(reason) ? '文件已存在，请换一个导出文件名。'
      : /Invalid glossary|Invalid version/.test(reason) ? '请检查术语文件版本、原文、译法和重复词条。'
      : '操作失败，请检查模型文件、服务配置或网络连接。'
  }
  finally { busy.value = false }
}
onMounted(() => run(async () => {
  data.value = await api.settings()
  webBytes.value = await api.webCache(false)
}))
function chooseModel(name: 'small' | 'turbo') {
  void run(async () => {
    if (!data.value || !await api.chooseModel(name)) return
    data.value.available = (await api.settings()).available
    data.value.model = name
    message.value = '校验通过。已记住文件位置，保存设置后使用。'
  })
}
function clearCache() {
  void run(async () => {
    webBytes.value = await api.webCache(true)
    message.value = '网页缓存已清理，保留网站登录数据和个人词条。'
  })
}
function add(rule?: Rule) {
  data.value?.rules.unshift(rule ? { ...rule } : { id: crypto.randomUUID(), source: '', target: '', domain: 'global', language: 'en', mode: 'fixed', enabled: true, caseSensitive: false })
}
function merge() {
  if (!data.value) return
  previous.value = [...data.value.rules]
  data.value.rules.push(...added.value)
  incoming.value = undefined
}
function save(test: boolean) {
  void run(async () => {
    if (!data.value) return
    const { domains, model, rules, endpoint, modelId, provider } = data.value
    await api.save({ cpu: !!data.value.cpu, domains: [...domains], model, rules: rules.map(r => ({ ...r })), endpoint, modelId, provider }, key.value)
    key.value = ''
    data.value = await api.settings()
    message.value = '已保存。回到视频，点击翻译即可使用。'
    if (test) message.value = `测试译文　${await api.testService()}`
  })
}
function importFile() { void run(async () => { incoming.value = await api.importRules() ?? undefined }) }
function exportFile() { void run(async () => {
  if (data.value && await api.exportRules(data.value.rules.map(r => ({ ...r })))) message.value = '个人词条已导出。'
}) }
</script>

<template>
  <main class="preferences">
    <div v-if="data" class="sheet">
      <div class="heading"><h2>翻译设置</h2><span>{{ locked ? '请在整片翻译或导出结束后保存' : '保存后结束当前翻译，视频继续播放' }}</span>
        <button :disabled="busy || locked" @click="save(true)">保存并测试短句</button>
        <button class="primary" :disabled="busy || locked" @click="save(false)">保存设置</button>
      </div>
      <p v-if="message || busy" role="status">{{ busy ? '处理中…' : message }}</p>
      <h3>模型与服务</h3>
      <div class="row">
        <label>本地语音识别<select v-model="data.model" aria-label="本地语音识别">
          <option value="small" :disabled="!data.available.includes('small')">Whisper Small · Q5</option>
          <option value="turbo" :disabled="!data.available.includes('turbo')">Whisper Large V3 Turbo · Q5</option>
        </select></label>
        <label><input v-model="data.cpu" type="checkbox" />仅用 CPU 识别</label>
        <label>文字翻译<select v-model="data.provider" aria-label="文字翻译"><option value="local">本地 · Hy-MT3</option><option value="remote">远程 API</option></select></label>
      </div>
      <template v-if="data.provider === 'remote'">
        <p>保存后，测试短句或视频字幕及匹配的术语提示会发往指定服务。音频始终留在本机，重启后恢复本地翻译。</p>
        <div class="row">
          <input v-model.trim="data.endpoint" aria-label="服务地址" placeholder="https://example.com/v1" autocomplete="off" />
          <input v-model.trim="data.modelId" aria-label="模型 ID" placeholder="模型 ID" />
          <input v-model="key" aria-label="密钥" type="password" :placeholder="data.hasKey ? '同一地址留空沿用密钥' : '密钥（可选）'" autocomplete="off" />
        </div>
      </template>
      <details>
        <summary>本地模型文件与存储</summary>
        <p>语音模型来自 ggerganov / whisper.cpp，使用 GGML 量化格式。只记录选定位置，加载前核对 SHA-256。</p>
        <div v-for="(info, name) in modelFiles" :key="name" class="model-file">
          <span>{{ name === 'small' ? 'Whisper Small · Q5_1' : 'Whisper Large V3 Turbo · Q5_0' }} · {{ (info.size / 1048576).toFixed(1) }} MiB · {{ data.available.includes(name) ? '已找到' : '缺少文件' }}<code>{{ info.sha }}</code></span>
          <button :disabled="busy" @click="chooseModel(name)">选择已有文件</button>
        </div>
        <div class="model-file"><span>网页缓存 {{ webBytes === undefined ? '未知' : (webBytes / 1048576).toFixed(1) + ' MiB' }} · 清理时保留登录数据、模型和词条</span><button :disabled="busy" @click="clearCache">清理网页缓存</button></div>
      </details>
      <h3>术语库</h3>
      <div class="row packs"><label v-for="domain in domains" :key="domain"><input v-model="data.domains" type="checkbox" :value="domain" />{{ labels[domain] }}</label></div>
      <div class="row"><h4>个人词条</h4><button @click="add()">新增词条</button><button @click="importFile">导入</button><button :disabled="!data.rules.length" @click="exportFile">导出个人词条</button>
        <button v-if="previous" @click="data.rules = previous; previous = undefined">撤销导入</button>
      </div>
      <div v-if="incoming" class="row">新增 {{ added.length }} 条，保留本地冲突项 {{ incoming.length - added.length }} 条<button @click="merge">确认导入</button><button @click="incoming = undefined">取消</button></div>
      <div v-for="(rule, i) in data.rules" :key="rule.id" class="row rule">
        <input v-model="rule.enabled" type="checkbox" aria-label="启用词条" />
        <select v-model="rule.domain" aria-label="领域"><option v-for="(name, id) in labels" :key="id" :value="id">{{ name }}</option></select>
        <select v-model="rule.language" aria-label="原文语言"><option value="en">英</option><option value="ja">日</option><option value="ko">韩</option></select>
        <input v-model.trim="rule.source" aria-label="术语原文" placeholder="原文" maxlength="100" />
        <select v-model="rule.mode" aria-label="规则"><option value="fixed">固定译法</option><option value="keep">保留原形</option><option value="context">语境提示</option></select>
        <input v-model.trim="rule.target" aria-label="指定译法" placeholder="译法" maxlength="150" />
        <label><input v-model="rule.caseSensitive" type="checkbox" />区分大小写</label>
        <button @click="data.rules.splice(i, 1)">{{ data.defaults.some(d => d.id === rule.id) ? '恢复默认' : '移除' }}</button>
      </div>
      <div v-for="rule in defaults.filter(r => data?.domains.some(d => d === r.domain))" :key="rule.id" class="row builtin">
        <small>{{ labels[rule.domain] }}</small><strong>{{ rule.source }}</strong><span>{{ rule.target }}</span>
        <button :aria-label="`编辑 ${rule.source}`" @click="add(rule)">编辑</button><button @click="add({ ...rule, enabled: false })">禁用</button>
      </div>
    </div>
    <p v-else role="status">{{ message || '正在加载设置…' }}</p>
  </main>
</template>

<style scoped>
.preferences { overflow: auto; padding: 0 36px 60px; color: var(--muted); font-size: 13px }
details { padding:12px 0; line-height:1.7 }
summary { cursor:pointer; color:var(--ice) }
details p { margin:12px 0 }
.model-file { display:flex; align-items:center; gap:12px; padding:12px 0; border-top:1px solid var(--line) }
code { display:block; user-select:text; font-size:11px; overflow-wrap:anywhere }
.sheet { max-width: 960px; margin: auto }
.heading,.row,label { display:flex; align-items:center; gap:12px }
.heading { position:sticky; top:0; background:var(--ink); padding:24px 0 16px; border-bottom:1px solid var(--line) }
h2,h3,h4,strong { color:var(--text); font-weight:600; margin:0 }
h2 { font-size:22px; margin-right:10px }
h3 { margin:28px 0 16px; font-size:16px }
h4 { margin-right:auto }
span { flex:1 }
.row { margin-bottom:12px; gap:8px }
.packs { gap:24px; margin-bottom:22px }
label { white-space:nowrap; gap:6px }
.primary,.primary:hover { background:var(--ice); color:var(--ink) }
button,[role=status] { color:var(--ice) }
input,select { color:var(--text); background:var(--panel); border:1px solid var(--line); padding:7px; border-radius:6px; font:inherit; min-width:0 }
input:focus-visible,select:focus-visible { outline:2px solid var(--ice) }
input[type=checkbox] { flex:none; accent-color:var(--ice) }
.builtin { margin:0; padding:6px 0; border-top:1px solid var(--line) }
.builtin small { width:80px }
.builtin strong { flex:1 }
@media(max-width:920px) { .rule { flex-wrap:wrap } .heading span { display:none } }
</style>
