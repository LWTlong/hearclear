<script setup lang="ts">
import { computed } from 'vue'
import type { ComfyStudioState } from '../shared/browser'
import Icon from './AppIcon.vue'

const { studio } = defineProps<{ studio: ComfyStudioState }>()
const { send } = window.browser
const ready = computed(() => studio.phase === 'ready')
const hasJobs = computed(() => !!(studio.running || studio.pending))
const mode = computed(() => studio.profile === 'compact' ? '低显存' : '均衡')
const phase = computed(() => {
  if (studio.phase === 'starting') return '正在启动本地 ComfyUI'
  if (studio.phase === 'stopping') return '正在停止引擎并释放资源'
  if (studio.phase === 'failed') return studio.stoppedForMemory ? '任务因内存不足中断' : '无法加载创作工作台'
  if (!studio.connected) return '正在重新连接本地引擎'
  if (studio.node && studio.running) return `${studio.node} · ${studio.pending ?? 0} 项排队`
  return hasJobs.value ? `${studio.running ?? 0} 项运行，${studio.pending ?? 0} 项排队` : '队列空闲'
})
const memory = (value: number) => (value / 1024).toFixed(1)
</script>

<template>
  <main class="studio-shell" :data-phase="studio.phase">
    <header class="studio-bar">
      <button class="back" type="button" :disabled="studio.phase === 'stopping'" @click="send({ action: 'closeComfyStudio' })">
        <Icon name="back" /><span>{{ hasJobs ? '停止并退出' : '返回工作台' }}</span>
      </button>
      <h1>ComfyUI 创作</h1>
      <span class="mode" :title="studio.gpu?.name">{{ mode }}<span class="local"> · 本地</span></span>
      <div v-if="ready" class="usage" aria-label="本机资源">
        <span v-if="studio.gpu" :title="studio.gpu.name">显存 {{ memory(studio.gpu.total - studio.gpu.free) }} / {{ memory(studio.gpu.total) }} GiB</span>
        <span v-if="studio.commitFree !== undefined" :title="studio.ramFree === undefined ? undefined : `空闲物理内存 ${memory(studio.ramFree)} GiB`">内存提交余量 {{ memory(studio.commitFree) }} GiB</span>
        <span v-else-if="studio.ramFree !== undefined">空闲内存 {{ memory(studio.ramFree) }} GiB</span>
      </div>
      <span class="phase" role="status" :title="studio.notice || phase">{{ studio.notice || phase }}</span>
      <div v-if="ready" class="studio-tools">
        <button type="button" :disabled="hasJobs || !studio.connected" @click="send({ action: 'freeComfyStudio' })">释放模型</button>
        <button type="button" @click="send({ action: 'comfyStudioFiles' })">输出文件</button>
      </div>
    </header>
    <section v-if="!ready" class="studio-status" aria-live="polite">
      <Icon name="mark" />
      <h2>{{ phase }}</h2>
      <p v-if="studio.reason">{{ studio.reason }}</p>
      <p v-else-if="studio.phase === 'starting'">正在加载节点、模型列表和素材库。</p>
      <button v-if="studio.phase === 'failed'" class="retry" type="button" @click="send({ action: 'openComfyStudio', profile: studio.profile })">重新启动</button>
    </section>
  </main>
</template>

<style scoped>
.studio-shell { height:100vh; background:var(--ink); color:var(--text); }
.studio-bar { height:48px; display:flex; align-items:center; gap:14px; padding:0 152px 0 14px; border-bottom:1px solid var(--line); background:#10151d; -webkit-app-region:drag; }
.studio-bar h1 { display:block; font-size:14px; line-height:1; letter-spacing:0; white-space:nowrap; }
.studio-bar button,.retry { -webkit-app-region:no-drag; font-size:12px; white-space:nowrap; border:1px solid var(--line); border-radius:6px; padding:6px 9px; color:var(--text); }
.studio-bar button:enabled:hover { background:#233341; }
button:focus-visible { outline:2px solid var(--ice); outline-offset:2px; }
.back { display:flex; gap:6px; align-items:center; }
.back .icon { width:14px; height:14px; }
.mode { color:var(--ice); font-size:12px; white-space:nowrap; }
.usage { display:flex; gap:12px; color:#c3d4df; font-size:11px; white-space:nowrap; font-variant-numeric:tabular-nums; }
.phase { margin-left:auto; color:var(--muted); min-width:0; font-size:11px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.studio-tools { display:flex; gap:7px; }
.studio-tools button { flex-shrink:0; }
.studio-status { display:grid; justify-items:start; gap:14px; width:min(480px,90%); margin:clamp(36px,15vh,120px) auto 0; }
.studio-status .icon { width:32px; height:32px; color:var(--ice); }
.studio-status h2 { margin:0; font-size:28px; font-weight:600; }
.studio-status p { margin:0; color:var(--muted); }
.retry { padding:8px 14px; color:var(--ink); background:var(--ice); }
@media(max-width:1040px) {
  .studio-bar { gap:8px; }
  .local,.usage span:not(:last-child) { display:none; }
}
</style>
