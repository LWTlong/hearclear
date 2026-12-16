<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { Tab } from '../shared/browser'
import Icon from './AppIcon.vue'
const props = defineProps<{ tab: Tab; label: string; local: boolean }>()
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
const selected = computed(() => rows.value.findLastIndex(r => r.startMs <= Math.round((props.tab.media?.seconds ?? 0) * 1000)))
function scroll() {
  list.value?.querySelector('[aria-current=true]')?.scrollIntoView({ block: 'nearest' })
}
watch(selected, () => { if (follow.value && !filter.value) scroll() }, { flush: 'post' })
function time(ms: number) { return `${Math.floor(ms/60000)}:${String(Math.floor(ms/1000)%60).padStart(2,'0')}` }
const note = computed(() => {
  if (props.tab.mode === 'off') return '开启翻译后，可在这里搜索原文或中文，点选一句回到对应画面。'
  switch (props.tab.subtitleStatus) {
    case 'missing': return props.tab.player ? '可授权分段读取此视频，提前生成字幕。' : '没有可读取的字幕或已验证的预读来源。可选择仅识别当前视频的声音。'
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
    <div class="summary"><span>{{ tab.mode === 'off' ? '尚未开启' : label }}</span><span v-if="tab.speech">已预译 {{ tab.speech.ahead }} 秒</span><span v-else-if="tab.rows?.length">最近 {{ tab.rows.length }} 句</span></div>
    <input v-model="filter" type="search" aria-label="搜索字幕" placeholder="搜索原文或译文" />
    <div ref="list" class="sentences" @wheel="follow = false" @touchmove="follow = false">
      <p v-if="!rows.length">{{ filter ? '没有找到匹配的字幕' : note }}</p>
      <button v-for="(row, i) in rows" :key="`${row.startMs}-${row.text}`" :aria-current="i === selected" :disabled="!tab.media?.duration" @click="send({ action: 'seek', id: tab.id, startMs: row.startMs })">
        <time>{{ time(row.startMs) }}</time><span>{{ row.text }}<b v-if="row.zh">{{ row.zh }}</b></span>
      </button>
    </div>
    <details>
      <summary>预读诊断</summary>
      <div v-for="(label, k) in checks" :key="k" class="check"><span>{{ label }}</span><span :class="tab.checks?.[k].state">{{ tab.checks?.[k].reason ?? '尚未验证' }}</span></div>
      <button @click="exportDiagnostic">保存脱敏诊断</button>{{ saved }}
    </details>
    <div class="tools">
      <button v-if="!follow" @click="follow = true; filter = ''; scroll()">跟随播放</button>
      <button v-if="tab.mode === 'off' || ['failed','speechError','missing'].includes(tab.subtitleStatus)" class="primary" @click="emit('translate')">{{ tab.mode === 'off' ? '开始翻译' : tab.subtitleStatus === 'missing' ? '仅识别此视频' : '重试' }}</button>
      <button v-if="local" :title="tab.imported" @click="send({action: tab.imported ? 'removeCaptions' : 'importCaptions'})">{{ tab.imported ? '移除外挂字幕' : '导入 SRT / VTT' }}</button>
      <button v-if="local" @click="emit('export')">剪辑与导出</button>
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
</style>
