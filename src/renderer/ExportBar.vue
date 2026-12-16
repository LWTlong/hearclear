<script setup lang="ts">
import { computed, ref } from 'vue'
import { validExport, type ExportOptions } from '../shared/export.mjs'
import Icon from './AppIcon.vue'

const props = defineProps<{ id: number; duration: number; initial: 'srt' | 'mp4'; saving: boolean; imported?: string }>()
const emit = defineEmits<{ close: [] }>()
const format = ref<ExportOptions['format']>(props.initial)
const mode = ref<ExportOptions['mode']>('bilingual')
const durationMs = Math.round(props.duration * 1000)
const clips = ref([{ start: 0, end: durationMs / 1000 }])
const ms = (time: number) => Number.isFinite(time) ? Math.round(time * 1000) : NaN
const options = computed(() => ({
  format: format.value, mode: mode.value,
  clips: clips.value.map(c => ({ startMs: ms(c.start), endMs: ms(c.end) }))
}))
const valid = computed(() => validExport(options.value, durationMs))
const total = computed(() => options.value.clips.reduce((sum, c) => sum + c.endMs - c.startMs, 0))
const markFailed = ref(false)
async function mark(clip: { start: number; end: number }, key: 'start' | 'end') {
  const position = await window.browser.clipPosition(props.id)
  markFailed.value = position === null
  if (position !== null) clip[key] = position / 1000
}
function locate(start: number) {
  window.browser.send({ action: 'seek', id: props.id, startMs: ms(start) })
}
function save() {
  if (!valid.value || props.saving) return
  void window.browser.exportLocal(props.id, options.value)
}
</script>

<template>
  <aside aria-label="剪辑与导出" @keydown.esc="emit('close')">
    <div class="heading"><Icon name="clip" /><strong>剪辑与导出</strong><button @click="emit('close')">返回</button></div>
    <div class="body">
      <div class="fields">
        <label>导出格式<select v-model="format" aria-label="导出格式"><option value="srt">SRT 字幕</option><option value="vtt">WebVTT</option><option value="mp4">硬字幕 MP4</option></select></label>
        <label>导出语言<select v-model="mode" aria-label="导出语言"><option value="bilingual">双语</option><option value="original">原文</option><option value="chinese">中文</option></select></label>
      </div>
      <p>{{ imported ? `使用外挂字幕 ${imported}` : '从原片识别语音' }}。{{ format === 'mp4' ? '字幕会永久嵌入新视频。' : '仅保存字幕文件。' }}</p>
      <section v-for="(clip, i) in clips" :key="i">
        <div class="heading"><strong>片段 {{ i+1 }}</strong><button :disabled="!(ms(clip.start) >= 0 && ms(clip.start) < durationMs)" @click="locate(clip.start)">定位到起点</button></div>
        <div class="fields">
          <div v-for="key in (['start','end'] as const)" :key="key">
            <label>{{ key === 'start' ? '起点' : '终点' }}（秒）
              <input v-model.number="clip[key]" :aria-label="`片段 ${i+1} ${key === 'start' ? '起点' : '终点'}`" type="number" min="0" :max="durationMs / 1000" step="0.001" />
            </label>
            <button class="mark-time" :aria-label="`片段 ${i+1} 用当前时间作为${key === 'start' ? '起点' : '终点'}`" @click="mark(clip, key)">取当前时间</button>
          </div>
        </div>
      </section>
      <button v-if="clips.length === 1" class="change" @click="clips.push({ start: 0, end: durationMs / 1000 })">＋ 添加片段</button>
      <button v-else class="change" @click="clips.pop()">移除末段</button>
      <p v-if="clips.length === 2">按上方顺序拼接，允许重复选取同一段。</p>
      <p v-if="markFailed" role="alert">未能获取播放位置，请重新定位后再试。</p>
    </div>
    <footer>
      <p v-if="!valid" role="alert">起点须早于终点，且都在 0 至 {{ durationMs / 1000 }} 秒之间。</p>
      <div v-else><span>合计 {{ clips.length }} 段</span><strong>{{ total / 1000 }} 秒</strong></div>
      <button class="save" :disabled="!valid || saving" @click="save">另存为</button>
    </footer>
  </aside>
</template>

<style scoped>
aside { position:absolute; inset:88px 0 0 auto; width:min(356px,38vw); display:flex; flex-direction:column; background:var(--ink); border-left:1px solid var(--line); font-size:13px; font-variant-numeric:tabular-nums }
.heading,footer div { display:flex; align-items:center; gap:9px }
.heading button,footer strong { margin-left:auto }
aside > .heading { font-size:16px; padding:14px 16px }
.heading .icon,.mark-time,footer strong { color:var(--ice) }
.body { flex:1; overflow:auto; scrollbar-width:thin; padding:0 16px 14px }
.fields { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:10px }
label,p,button { color:var(--muted); font-size:12px }
p { margin-top:8px; line-height:1.65; overflow-wrap:anywhere }
input,select { display:block; width:100%; height:36px; margin-top:6px; background:var(--panel); color:var(--text); border:1px solid var(--line); padding:0 8px; border-radius:7px; font:inherit; font-size:13px }
input:focus-visible,select:focus-visible { outline:2px solid var(--ice) }
section { margin-top:16px; padding:10px 0 0; border-top:1px solid var(--line) }
section .heading { margin-bottom:6px }
.mark-time,.change,.save { width:100%; margin-top:5px }
.change { background:var(--panel); margin-top:14px; color:var(--text) }
footer { padding:14px 16px 18px; border-top:1px solid var(--line) }
[role=alert] { color:#ffce98; margin:0 }
.save,.save:enabled:hover { margin-top:12px; height:40px; background:var(--ice); color:var(--ink); font-size:14px; font-weight:600 }
.save:enabled:hover { background:#a0eee0 }
.save:focus-visible { outline-color:var(--ink); outline-offset:-4px }
</style>
