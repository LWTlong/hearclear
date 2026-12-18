<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { Tab } from '../shared/browser'
import Icon from './AppIcon.vue'
const props = defineProps<{ tab: Tab; label: string; local: boolean; running: boolean; blocked: boolean; comfy: boolean }>()
const emit = defineEmits<{ translate: []; export: [] }>()
const { send } = window.browser
const filter = ref('')
const saved = ref('')
const checks = { observed: '媒体来源', read: '读取数据', decoded: '音频解码', aligned: '时间对齐', saved: '原片保存' }
async function exportDiagnostic() {
  try { saved.value = await window.browser.diagnostic(props.tab.id) ? '诊断已保存' : '' }
  catch { saved.value = '请换一个新文件名' }
}
const list = ref<HTMLElement>()
const follow = ref(true)
const rows = computed(() => {
  const q = filter.value.trim().toLowerCase()
  return (props.tab.rows ?? []).filter(s => !q || `${s.text} ${s.zh}`.toLowerCase().includes(q)).sort((a,b) => a.startMs - b.startMs)
})
const selected = computed(() => {
  const now = Math.round((props.tab.media?.seconds ?? 0) * 1000)
  return rows.value.findLastIndex(r => r.startMs <= now && (!props.tab.captions || now < r.endMs))
})
function scroll() {
  list.value?.querySelector('[aria-current=true]')?.scrollIntoView({ block: 'nearest' })
}
watch(selected, () => { if (follow.value && !filter.value) scroll() }, { flush: 'post' })
function time(ms: number) { return `${Math.floor(ms/60000)}:${String(Math.floor(ms/1000)%60).padStart(2,'0')}` }
const languages = { en: '英语', ja: '日语', ko: '韩语', auto: '自动' }
const captions = computed(() => props.tab.captions)
const sourceNames: Record<string,string> = { timedtext:'CC 响应', transcript:'站点文字稿', texttrack:'原生字幕', player:'播放器字幕' }
const transcriptHint = computed(() => {
  if (!captions.value) return ''
  if (captions.value.reason === 'LOGIN_REQUIRED') return 'YouTube 要求验证身份。请在原网页完成验证。'
  if (captions.value.reason === 'UNPLAYABLE') return 'YouTube 当前无法播放该视频，请查看播放器提示。'
  if (captions.value.reason === 'MEDIA_ERROR') return '播放器无法读取视频，请检查原网页的播放状态。'
  if (captions.value.reason === 'WAITING_FOR_TRACK') return '正在等待新字幕轨，旧轨译文已清除。'
  return '正在检查播放器和站点文字稿。暂未读到后续字幕，可继续观看。'
})
const workflow = computed(() => props.tab.workflow)
const stages = { starting: '正在启动 ComfyUI 和本地模型', running: '正在生成双语字幕', failed: '整片翻译失败', cancelled: '整片翻译已取消', done: '整片翻译完成' }
const progress = computed(() => {
  const { subtitleStatus: status, speech, media, futureLines, checks, detected, language } = props.tab
  if (props.tab.mode === 'off' || workflow.value?.stage === 'done') return null
  if (captions.value?.part === 'waiting' && ['UNPLAYABLE','LOGIN_REQUIRED','MEDIA_ERROR'].includes(captions.value.reason)) {
    return { title: '等待 YouTube 恢复播放', detail: transcriptHint.value }
  }
  if (captions.value?.render === '等待画面') {
    return { title: '等待播放器画面', detail: `已保留 ${captions.value.total} 句字幕，画面恢复后将按播放位置显示。` }
  }
  if (['live', 'lagging', 'awaitingAudio'].includes(status)) {
    const reason = [checks?.read, checks?.decoded, checks?.aligned].find(c => c?.state === 'no')?.reason
    const observed = checks?.observed
    const detail = observed?.state === 'yes' ? '已发现候选媒体，本次选择了实时识别。' : observed?.at ? observed.reason : '只处理当前播放的声音，字幕可能滞后。'
    const lang = detected ? `自动识别为${languages[detected]}` : languages[language]
    return { title: '仅实时识别 · 未预读', detail: reason ?? detail, lang }
  }
  if (props.tab.checking) return { title: '核对音轨中 · 未预读', detail: '请保持 1× 播放，等待两段声音匹配。' }
  if (status === 'missing') {
    return { title: props.tab.candidate || props.tab.rebuffer ? '可尝试预译 · 尚未开始' : '未预读', detail: note.value }
  }
  if (speech?.ahead) {
    const until = time((media?.seconds ?? 0) * 1000 + speech.ahead * 1000)
    return { title: `音频已预读 ${speech.ahead} 秒`, detail: `已处理至 ${until}，后续已译 ${futureLines ?? 0} 句。`, ready: true }
  }
  const cc = captions.value
  if (cc?.total) {
    const title = status === 'gap' ? '当前区间暂无字幕' : props.tab.mode === 'original' ? '正在显示原文' :
      status === 'chinese' ? '视频已有中文字幕' : status === 'failed' ? '字幕翻译失败' : status !== 'ready' ? '正在翻译字幕' :
        futureLines ? `字幕已预译 ${futureLines} 句` : '字幕已就绪'
    const detail = `${sourceNames[cc.source]} · ${cc.complete ? '整轨' : '已读取'} ${cc.total} 句，连续就绪 ${cc.ahead} 秒。${cc.estimated ? `其中 ${cc.estimated} 句的结束时间为估算值。` : ''}`
    return { title, detail, ready: status === 'ready' || status === 'chinese' }
  }
  if (futureLines) return { title: `字幕已预译 ${futureLines} 句`, detail: '来自网页字幕时间轴。', ready: true }
  if (status === 'line') return { title: '逐句翻译 · 未预读', detail: transcriptHint.value || '跟随播放器当前显示的文字。' }
  if (status === 'listening' || speech) return { title: '音频预读 0 秒', detail: status === 'listening' ? '正在处理当前区间。' : '当前没有领先的音频区间。' }
  return null
})
const note = computed(() => {
  if (props.tab.mode === 'off') return '开启翻译后，可在这里搜索原文或中文，点选一句回到对应画面。'
  switch (props.tab.subtitleStatus) {
    case 'missing': {
      if (props.tab.rebuffer) return '无法独立读取此视频。可以重新缓冲并预译，播放器会重新加载并恢复进度。仅使用当前播放器收到的公开视频数据。'
      if (props.tab.candidate === 'mixed') return '已找到正在播放的视频。选择原页预译，可分段读取公开音频并提前生成字幕。'
      if (props.tab.candidate === 'cache') return '发现公开音频分片。请以 1× 播放，核对两段声音后使用网页缓存预译。'
      if (props.tab.candidate) return '发现候选音轨。请以 1× 播放，核对两段声音后开始预译。'
      if (transcriptHint.value && !props.tab.mismatch) return transcriptHint.value
      const checks = props.tab.checks
      const reason = [checks?.read, checks?.decoded, checks?.aligned].find(check => check?.state === 'no')?.reason ?? checks?.observed.reason
      return (reason ?? '暂时无法预读') + '。仅识别当前声音时，字幕可能滞后。'
    }
    case 'restricted': return '无法单独获取声音。可打开本地 MP4 并导入字幕。'
    case 'speechError': case 'failed': return '请检查音轨、模型或翻译服务，再重试。'
    case 'awaitingAudio': return '播放视频后开始收音。'
    case 'live': case 'lagging': return '只识别当前视频的声音，字幕可能滞后。'
    case 'chinese': return '视频已有中文字幕。'
    default: return props.tab.mode === 'original' ? '正在显示原文。' : '正在准备字幕…'
  }
})
</script>

<template>
  <aside aria-label="字幕侧栏">
    <div class="heading"><Icon name="captions" /><strong>字幕记录</strong><button aria-label="收起字幕侧栏" @click="send({ action: 'panel' })"><Icon name="close" /></button></div>
    <div v-if="workflow && (tab.mode === 'off' || workflow.stage === 'done')" class="progress workflow" :class="{ready: workflow.stage === 'done'}" :data-stage="workflow.stage">
      <div><strong>{{ stages[workflow.stage] }}</strong><span>{{ workflow.done }} / {{ workflow.total }}</span></div>
      <progress v-if="running" aria-label="整片翻译进度" :value="workflow.done || undefined" :max="workflow.total" />
      <template v-if="workflow.speech">识别 {{ workflow.speech.toUpperCase() }} · 翻译 {{ workflow.translation?.toUpperCase() ?? '等待对白' }} · {{ (workflow.elapsed / 1000).toFixed(1) }} 秒</template>
      <p v-if="workflow.reason">{{ workflow.reason }}</p>
    </div>
    <div v-if="!running" class="summary"><span>{{ tab.mode === 'off' ? '尚未开启' : label }}</span><span v-if="tab.rows?.length">{{ workflow?.stage === 'done' ? '全片' : '最近' }} {{ tab.rows.length }} 句</span></div>
    <div v-if="progress" class="progress" :class="{ ready: progress.ready }">
      <div><strong>{{ progress.title }}</strong><span>{{ progress.lang }}</span></div>
      {{ progress.detail }}
    </div>
    <input v-if="!running" v-model="filter" type="search" aria-label="搜索字幕" placeholder="搜索原文或译文" />
    <div ref="list" class="sentences" @wheel="follow = false" @touchmove="follow = false">
      <p v-if="running">音频和字幕只在本机处理。可以返回工作台，任务会在后台继续。关闭此视频将取消任务。</p>
      <p v-else-if="!rows.length && (filter || !progress || tab.subtitleStatus !== 'missing')">{{ filter ? '没有找到匹配的字幕' : note }}</p>
      <button v-for="(row, i) in rows" :key="`${row.startMs}-${row.text}`" :aria-current="i === selected" :disabled="!tab.media?.duration" @click="send({ action: 'seek', id: tab.id, startMs: row.startMs })">
        <time>{{ time(row.startMs) }}</time><span>{{ row.text }}<b v-if="row.zh">{{ row.zh }}</b></span>
      </button>
    </div>
    <details v-if="!running && workflow?.stage !== 'done'">
      <summary>预读诊断</summary>
      <template v-if="captions">
        <div class="check"><span>YouTube #{{ captions.media }}</span><span>{{ captions.part }} · 音轨 {{ captions.audio }} · CC {{ captions.cc == null ? '未知' : captions.cc ? '开' : '关' }}</span></div>
        <div class="check"><span>字幕轨</span><span :title="captions.tracks.join(' ')">{{ captions.selected || '未确定' }} / {{ captions.tracks.length }} 轨，a. 表示自动</span></div>
        <div class="check"><span>网络监听</span><span>{{ captions.observer }} · 启动前 {{ captions.before }} / 后 {{ captions.requests }}</span></div>
        <div class="check"><span>响应解析</span><span>{{ captions.http }} {{ captions.response }} · {{ captions.parsed }} 句</span></div>
        <div class="check"><span>时间轴</span><span>{{ captions.language }} {{ captions.end ? `${time(captions.start ?? 0)} – ${time(captions.end)}` : captions.reason || '等待数据' }}</span></div>
        <div v-if="captions.total" class="check"><span>时间精度</span><span>{{ captions.fractional }} 句起点含小数秒 · {{ captions.estimated }} 句估算结束</span></div>
        <div class="check"><span>后台进度</span><span>{{ captions.provider }} · {{ captions.completed }} / {{ captions.total }} · 配对 {{ captions.paired }}{{ captions.pending ? ' · 翻译中' : '' }}</span></div>
        <div class="check"><span>网页显示</span><span>{{ captions.render }} · 丢弃 {{ captions.dropped }} · 翻译失败 {{ captions.failed }}</span></div>
      </template>
      <div v-for="(label, k) in checks" :key="k" class="check"><span>{{ label }}</span><span :class="tab.checks?.[k].state">{{ tab.checks?.[k].reason ?? '尚未验证' }}</span></div>
      <button @click="exportDiagnostic">保存脱敏诊断</button>{{ saved }}
    </details>
    <div v-if="!running" class="tools">
      <button v-if="local && comfy && !tab.imported && tab.media?.duration" :disabled="blocked" @click="send({ action:'runWorkflow' })">{{ workflow ? '重新整片翻译' : '整片翻译' }}</button>
      <button v-if="!follow" @click="follow = true; filter = ''; scroll()">跟随播放</button>
      <button v-if="tab.candidate" class="primary" :disabled="tab.candidate !== 'mixed' && (!tab.media?.playing || tab.media.rate !== 1)" @click="send({action:'inline'})">{{ tab.candidate === 'mixed' ? '提前翻译此视频' : '核对并预译' }}</button>
      <button v-if="tab.mode === 'off' || ['failed','speechError','missing'].includes(tab.subtitleStatus)" class="primary" @click="emit('translate')">{{ tab.mode === 'off' ? '开始翻译' : tab.subtitleStatus === 'missing' ? '仅识别此视频' : '重试' }}</button>
      <button v-if="local" :title="tab.imported" @click="send({action: tab.imported ? 'removeCaptions' : 'importCaptions'})">{{ workflow?.stage === 'done' ? '移除整片字幕' : tab.imported ? '移除外挂字幕' : '导入 SRT / VTT' }}</button>
      <button v-if="local" :disabled="blocked" @click="emit('export')">剪辑与导出</button>
      <button @click="send({ action: 'settings' })">术语与模型</button>
    </div>
  </aside>
</template>

<style scoped>
aside { position:absolute; inset:88px 0 0 auto; width:min(356px,38vw); background:var(--ink); display:flex; flex-direction:column; border-left:1px solid var(--line); padding:18px 16px 12px; gap:14px }
.heading,.summary,.tools { display:flex; align-items:center; gap:8px }
.heading { font-size:16px }
.heading .captions,.summary { color:var(--ice) }
.heading button { margin-left:auto }
.summary { font-size:12px; justify-content:space-between }
.progress { font-size:12px; line-height:1.6; color:var(--muted); font-variant-numeric:tabular-nums }
.progress div { display:flex; justify-content:space-between; gap:6px; margin-bottom:3px }
.progress strong { font-size:13px; color:var(--text) }
progress { display:block; width:100%; accent-color:var(--ice); margin:8px 0 }
.workflow p { margin:6px 0; color:#ffd09e }
.progress.ready strong { color:var(--ice) }
input { flex:none; height:36px; border:1px solid var(--line); background:var(--panel); padding:0 12px; border-radius:9px; font-size:13px }
input:focus { border-color:var(--ice) }
.sentences { flex:1; overflow:auto; scrollbar-width:thin; scrollbar-color:var(--raised) transparent }
p { margin:32px 12px; color:var(--muted); line-height:1.9 }
.sentences button { display:grid; grid-template-columns:42px 1fr; width:100%; height:auto; padding:12px 8px; line-height:1.55; text-align:left; align-items:baseline; font-size:13px; color:var(--muted); overflow-wrap:anywhere }
.sentences button[aria-current=true] { background:#79e2d012; box-shadow:inset 2px 0 var(--ice) }
.sentences button[aria-current=true] time { color:var(--ice) }
time { font-size:12px; font-variant-numeric:tabular-nums }
b { display:block; margin-top:4px; font-size:14px; color:var(--text); font-weight:500 }
details { color:var(--muted); font-size:12px; overflow:auto; max-height:45% }
summary { cursor:pointer; padding:4px }
.check { display:grid; grid-template-columns:64px 1fr; margin:8px 4px }
.yes { color:var(--ice) }
.no { color:#ffb3a3 }
.tools { border-top:1px solid var(--line); padding-top:12px; flex-wrap:wrap; font-size:12px; gap:4px }
.tools button { background:var(--panel) }
.tools .primary { background:var(--ice); color:var(--ink) }
@media (max-height:620px) { aside { padding-block:8px; gap:7px } .tools { padding-top:6px } }
</style>
