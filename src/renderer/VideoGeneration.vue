<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { BrowserState } from '../shared/browser'
import Icon from './AppIcon.vue'

const props = defineProps<{ video: NonNullable<BrowserState['video']>; device?: BrowserState['hardware'] }>()
const { send, generatedPreview, saveGenerated } = window.browser
const prompt = ref('')
const preview = ref('')
const previewFailed = ref(false)
const saving = ref(false)
const saveStatus = ref('')
const resultId = computed(() => props.video.job?.phase === 'done' ? props.video.job.id : undefined)
const status = computed(() => {
  const job = props.video.job
  if (!job) return '输入提示词后开始生成'
  switch (job.phase) {
    case 'starting': return '正在启动 ComfyUI'
    case 'text': return '正在加载文本编码器并处理提示词'
    case 'sample': return job.step ? `正在生成画面 · ${job.step} / ${props.video.preset.steps} 步` : '正在加载视频模型'
    case 'decode': return '正在分块解码画面'
    case 'encode': return '正在编码 MP4'
    case 'cancelling': return '正在停止并释放显存'
    case 'done': return '生成完成'
    case 'failed': return job.reason ?? '生成失败'
    case 'cancelled': return '已取消生成'
    default: return '输入提示词后开始生成'
  }
})

watch(resultId, async (id, _, onCleanup) => {
  preview.value = saveStatus.value = ''
  previewFailed.value = false
  if (id === undefined) return
  let disposed = false
  let url = ''
  onCleanup(() => { disposed = true; if (url) URL.revokeObjectURL(url) })
  try {
    const bytes = await generatedPreview(id)
    if (disposed) return
    if (!bytes) { previewFailed.value = true; return }
    url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: 'video/mp4' }))
    preview.value = url
  } catch { if (!disposed) previewFailed.value = true }
}, { immediate: true })

function start() {
  if (!prompt.value.trim() || props.video.busy || props.video.unavailable || props.video.blocked) return
  send({ action: 'generateVideo', prompt: prompt.value })
}

async function save() {
  const id = resultId.value
  if (id === undefined || saving.value) return
  saving.value = true
  saveStatus.value = ''
  try {
    const result = await saveGenerated(id)
    if (resultId.value !== id) return
    if (result === 'saved') saveStatus.value = 'MP4 已保存'
    if (result === 'failed') saveStatus.value = '保存失败。请检查目标位置，或换用新的文件名。'
  } catch { if (resultId.value === id) saveStatus.value = '保存失败，请重试。' }
  finally { saving.value = false }
}
</script>

<template>
  <section class="generation" aria-labelledby="generation-title">
    <div class="generation-header">
      <div>
        <h2 id="generation-title">生成视频</h2>
        <p>用 Wan 2.1 在本机生成无声短片。</p>
      </div>
      <span v-if="device" class="device">{{ device.name }} <span>{{ Math.round(device.total / 1024) }} GB</span></span>
    </div>
    <div class="workspace">
      <form class="input" @submit.prevent="start">
        <label for="video-prompt">提示词</label>
        <textarea id="video-prompt" v-model="prompt" maxlength="720" :disabled="video.busy"
          placeholder="例：一只红狐狸穿过下雪的松林，镜头从侧面跟拍。" />
        <div class="spec">
          <span>低显存 · {{ video.preset.width }} × {{ video.preset.height }} · {{ (video.preset.frames / video.preset.fps).toFixed(1) }} 秒</span>
          <span>{{ prompt.length }} / 720</span>
        </div>
        <p v-if="video.unavailable || video.blocked" class="notice">
          {{ video.unavailable || '请先结束字幕翻译或导出任务。' }}
          <button v-if="video.unavailable" type="button" @click="send({ action: 'videoStatus' })">重新检测</button>
        </p>
        <div class="controls">
          <button v-if="video.busy" type="button" class="secondary" :disabled="video.job?.phase === 'cancelling'" @click="send({ action: 'cancelGeneration' })">取消生成</button>
          <button v-else class="primary" :disabled="!prompt.trim() || !!video.unavailable || video.blocked || saving"><Icon name="clip" />生成短片</button>
        </div>
      </form>
      <div class="result">
        <div class="screen" :style="{ aspectRatio: `${video.preset.width} / ${video.preset.height}` }">
          <video v-if="preview && !previewFailed" :src="preview" controls playsinline preload="auto" aria-label="生成的视频预览" @error="previewFailed = true" />
          <div v-else class="empty">
            <Icon name="clip" />
            <span>{{ previewFailed ? '预览加载失败，仍可保存 MP4' : '视频预览' }}</span>
          </div>
        </div>
        <div class="status" role="status" :data-phase="video.job?.phase">{{ status }}</div>
        <progress v-if="video.busy" :value="video.job?.phase === 'sample' && video.job.step ? video.job.step : undefined"
          :max="video.preset.steps" aria-label="视频生成进度" />
        <div v-if="video.job?.phase === 'done'" class="details">
          <span>用时 {{ Math.round((video.job.elapsedMs ?? 0) / 1000) }} 秒 · CUDA 分配器峰值 {{ video.job.peakMiB }} MiB</span>
          <button type="button" class="secondary" :disabled="saving" @click="save">{{ saving ? '保存中' : '保存 MP4' }}</button>
        </div>
        <p v-if="saveStatus" class="save-status" role="status">{{ saveStatus }}</p>
      </div>
    </div>
  </section>
</template>

<style scoped>
.generation { width:min(1024px, calc(100% - 48px)); margin:clamp(24px,6vh,64px) auto 40px }
.generation-header { display:flex; align-items:end; justify-content:space-between; flex-wrap:wrap; gap:14px; margin-bottom:24px }
.generation-header h2 { margin:0; font-size:clamp(32px, 4vw, 48px); font-weight:600; letter-spacing:.015em }
.generation-header p { margin:8px 0 0; color:var(--muted) }
.device { padding:8px 12px; border:1px solid var(--line); border-radius:8px; color:#c4d2e0; font-size:13px }
.device span { margin-left:6px; color:var(--ice) }
.workspace { display:grid; grid-template-columns:minmax(0, 1fr) minmax(0, 1fr); gap:clamp(16px,3vw,32px); align-items:start }
.input { display:grid; gap:12px; padding:20px; border:1px solid var(--line); border-radius:14px; background:#16212d }
.input label { font-size:14px; font-weight:600 }
textarea { width:100%; min-height:140px; resize:vertical; border-radius:8px; border:1px solid #62768975; padding:12px; background:#101923; color:var(--text); font:inherit; line-height:1.6; user-select:text }
textarea::placeholder { color:var(--muted) }
.spec,.details { display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:6px 12px; color:var(--muted); font-size:12px; font-variant-numeric:tabular-nums }
.controls { display:flex; justify-content:flex-start; margin-top:4px }
.primary,.secondary { display:inline-flex; align-items:center; gap:8px; min-height:38px; border-radius:8px; padding:0 13px; font-size:13px; font-weight:600 }
.primary { background:var(--ice); color:#0d2531 }
.secondary { border:1px solid #62768975; background:#16212d; color:var(--text) }
.primary:enabled:hover { background:#a7f4e6; color:#0d2531 }
.secondary:enabled:hover { border-color:var(--ice) }
textarea:focus-visible, button:focus-visible { outline:2px solid var(--ice); outline-offset:2px }
.notice,.save-status { color:#ffd09e; line-height:1.5; font-size:13px; margin:0 }
.notice button { color:var(--ice); padding:2px 6px }
.result { display:grid; gap:10px }
.screen { width:100%; border-radius:14px; overflow:hidden; background:#0b131c; border:1px solid var(--line); display:grid; place-items:center }
.screen video { display:block; width:100%; height:100%; object-fit:contain }
.empty { display:grid; justify-items:center; gap:9px; padding:12px; color:var(--muted); font-size:13px }
.empty .icon { width:25px; height:25px }
.status { min-height:1.4em; font-size:13px; line-height:1.4; color:var(--text) }
.status[data-phase="failed"] { color:#ffd09e }
progress { width:100%; height:6px; accent-color:var(--ice) }
@media(max-width:650px) { .workspace { grid-template-columns:1fr } }
</style>
