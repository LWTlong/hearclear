<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { BrowserState } from '../shared/browser'
import Icon from './AppIcon.vue'
import CreationPanel from './CreationPanel.vue'

const props = defineProps<{ video: NonNullable<BrowserState['video']>; device?: BrowserState['hardware'] }>()
const { send, generatedPreview, saveGenerated } = window.browser
const mode = ref<'text' | 'motion' | 'story'>(props.video.job?.mode === 'story' ? 'story' : props.video.job?.mode ? 'motion' : 'text')
const prompt = ref('')
const shape = computed(() => props.video.job?.size?.join(' / ') ?? '384 / 224')
const stepCount = computed(() => props.video.job?.steps ?? props.video.preset.steps)
const tracked = computed(() => props.video.job?.hits ? ` · 识别到人物 ${props.video.job.hits} 帧` : '')
const preview = ref('')
const previewFailed = ref(false)
const saving = ref(false)
const saveStatus = ref('')
const resultId = computed(() => props.video.job?.phase === 'done' ? props.video.job.id : undefined)
const stages: Record<string, string> = { pose: '动作提取', text: '文本编码', reference: '参考编码', sample: '采样', decode: '解码', encode: '输出', edit: '剪辑' }
const status = computed(() => {
  const job = props.video.job
  if (!job) return mode.value === 'motion' ? '选择样片后可单独验证动作' : mode.value === 'story' ? '拆分镜头后可逐镜修改' : '输入提示词后开始生成'
  const shot = job.shot ? `第 ${job.shot} / ${job.count} 段 · ` : ''
  switch (job.phase) {
    case 'starting': return '正在启动 ComfyUI'
    case 'pose': return `提取人体动作 · 第 ${job.step || 0} 帧`
    case 'reference': return shot + '正在编码参考条件'
    case 'edit': return '正在按分镜合成视频'
    case 'text': return job.mode ? `正在逐层编码文本 · ${job.step ?? 0} / 24 层` : '正在加载文本编码器并处理提示词'
    case 'sample': return shot + (job.step ? `正在生成画面 · ${job.step} / ${stepCount.value} 步` : '正在加载视频模型')
    case 'decode': return '正在分块解码画面'
    case 'encode': return '正在编码 MP4'
    case 'cancelling': return '正在停止并释放显存'
    case 'done': return job.previewShot !== undefined ? `第 ${job.previewShot + 1} 镜试拍完成` :
      (job.mode === 'pose' ? '骨架预览完成' : '生成完成') + tracked.value
    case 'failed': {
      const stage = job.failedStage && stages[job.failedStage]
      return (job.mode && stage ? shot + stage + '失败 · ' : '') + (job.reason ?? '生成失败')
    }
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
        <p>{{ mode === 'text' ? '用 Wan 2.1 在本机生成无声短片。' : mode === 'motion' ? '用样片控制动作，用照片提供角色外观。' : '把小剧情拆成短镜头，再按时间线自动剪辑。' }}</p>
      </div>
      <span v-if="device" class="device">{{ device.name }} <span>{{ Math.round(device.total / 1024) }} GB</span></span>
    </div>
    <nav class="modes" aria-label="创作方式">
      <button type="button" :disabled="video.busy" :aria-pressed="mode === 'text'" @click="mode = 'text'">文字短片</button>
      <button type="button" :disabled="video.busy" :aria-pressed="mode === 'motion'" @click="mode = 'motion'">动作复刻</button>
      <button type="button" :disabled="video.busy" :aria-pressed="mode === 'story'" @click="mode = 'story'">剧情短片</button>
    </nav>
    <div class="workspace">
      <KeepAlive><CreationPanel v-if="mode !== 'text'" :mode="mode" :video="video" :saving="saving" /></KeepAlive>
      <form v-if="mode === 'text'" class="input" @submit.prevent="start">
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
        <div class="screen" :style="{ aspectRatio: shape }">
          <video v-if="preview && !previewFailed" :src="preview" controls playsinline preload="auto" aria-label="生成的视频预览" @error="previewFailed = true" />
          <div v-else class="empty">
            <Icon name="clip" />
            <span>{{ previewFailed ? '预览加载失败，仍可保存 MP4' : '视频预览' }}</span>
          </div>
        </div>
        <div class="status" role="status" :data-phase="video.job?.phase">{{ status }}</div>
        <progress v-if="video.busy" :value="video.job?.phase === 'sample' && video.job.step ? video.job.step : undefined"
          :max="stepCount" aria-label="视频生成进度" />
        <div v-if="video.job?.phase === 'done'" class="details">
          <span>用时 {{ Math.round((video.job.elapsedMs ?? 0) / 1000) }} 秒<span v-if="video.job.peakMiB"> · CUDA 分配器峰值 {{ video.job.peakMiB }} MiB</span></span>
          <button type="button" class="secondary" :disabled="saving" @click="save">{{ saving ? '保存中' : '保存 MP4' }}</button>
        </div>
        <p v-if="video.job?.fallback" class="save-status">显卡不可用或显存不足，已切换为 CPU。</p>
        <p v-if="video.job?.reusedPose" class="spec">已复用上次提取的动作。</p>
        <p v-if="video.job?.reusedShots" class="spec">已复用 {{ video.job.reusedShots }} 个完成的镜头。</p>
        <details v-if="video.job?.ramMiB" class="telemetry">
          <summary>子进程内存峰值 {{ video.job.ramMiB }} MiB · 种子 {{ video.job.seed }}</summary>
          <p>可用物理内存最低 {{ video.job.minFreeMiB }} MiB<span v-if="video.job.minCommitMiB !== undefined"> · 提交余量最低 {{ video.job.minCommitMiB }} MiB</span></p>
          <p v-if="video.job.phase !== 'done' && video.job.peakMiB">CUDA 分配器峰值 {{ video.job.peakMiB }} MiB</p>
          <p v-for="(amount, key) in video.job.usage" :key="key">{{ stages[key] }} · 采样峰值 {{ amount }} MiB</p>
        </details>
        <button v-if="video.busy && mode !== 'text'" type="button" class="secondary" :disabled="video.job?.phase === 'cancelling'" @click="send({ action: 'cancelGeneration' })">停止任务</button>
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
.modes { display:flex; gap:6px; margin-bottom:18px }
.modes button { border-radius:8px; padding:8px 15px; font-size:13px; color:var(--muted) }
.modes button[aria-pressed=true] { background:#213b41; color:var(--ice) }
.result { display:grid; gap:10px; min-width:0; position:sticky; top:72px }
.result .screen { max-height:60vh; width:100%; min-height:0 }
.result video { max-height:60vh }
@media(max-width:650px) { .result { position:static } }
.screen { width:100%; border-radius:14px; overflow:hidden; background:#0b131c; border:1px solid var(--line); display:grid; place-items:center }
.screen video { display:block; width:100%; height:100%; object-fit:contain }
.empty { display:grid; justify-items:center; gap:9px; padding:12px; color:var(--muted); font-size:13px }
.empty .icon { width:25px; height:25px }
.status { min-height:1.4em; font-size:13px; line-height:1.4; color:var(--text) }
.telemetry { color:var(--muted); font-size:12px; user-select:text; line-height:1.8 }
.telemetry summary { cursor:pointer }
.status[data-phase="failed"] { color:#ffd09e }
progress { width:100%; height:6px; accent-color:var(--ice) }
@media(max-width:650px) { .workspace { grid-template-columns:1fr } }
</style>
