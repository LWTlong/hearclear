<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { BrowserState } from '../shared/browser'
import { creationPlan, splitStory, validCreation, type Asset, type AssetType, type Creation } from '../shared/creation.mts'

const props = defineProps<{ mode: 'motion' | 'story'; video: NonNullable<BrowserState['video']>; saving: boolean }>()
const { pickAsset, send } = window.browser
const source = ref<Asset>()
const photos = ref<Asset[]>([])
const photo = ref('')
const saved = computed(() => props.video.cast.some(item => item.id === photo.value))
const roles = computed(() => [...props.video.cast, ...photos.value.filter(item => !props.video.cast.some(role => item.id === role.id))])
async function remember() {
  const id = photo.value, keep = !saved.value
  error.value = await window.browser.rememberPhoto(id, keep)
  if (!error.value && !keep && !photos.value.some(item => item.id === id)) photo.value = ''
}
const start = ref(0), anchor = ref<number | null>(null), motionSeconds = ref(2), storySeconds = ref(15)
const profile = ref<Creation['profile']>('compact')
const cpu = ref(false), audio = ref(true)
const size = ref<Creation['size']>('portrait')
const seed = ref(5912307)
const prompt = ref(''), script = ref(''), continuity = ref(''), shots = ref<string[]>([])
const error = ref(''), choosing = ref(false)
const question = ref(''), answer = ref(''), planning = ref(false)
const story = computed(() => props.mode === 'story')
const locked = computed(() => props.video.busy || choosing.value || props.saving || planning.value)
const edit = computed(() => ({
  mode: props.mode, start: story.value ? 0 : start.value,
  seconds: story.value ? storySeconds.value : motionSeconds.value,
  size: size.value, anchor: anchor.value, seed: seed.value, cpu: cpu.value,
  profile: profile.value,
  source: story.value ? undefined : source.value?.id, photo: photo.value || undefined, audio: !story.value && audio.value,
  prompts: story.value ? shots.value.map(text => text.trim() ? [continuity.value.trim(), text.trim()].filter(Boolean).join('。') : '') :
    [`Single performer, full body, follow the reference pose sequence. ${prompt.value.trim()}`]
}))
const plan = computed(() => creationPlan(edit.value))
const preview = computed<Creation>(() => ({ ...edit.value, mode: 'pose', photo: undefined, audio: false, prompts: [] }))
const available = computed(() => !props.video.blocked && !locked.value)
const canRender = computed(() => available.value && !props.video.creation[props.mode] && validCreation(edit.value))
const canPreview = computed(() => available.value && !props.video.creation.pose && validCreation(preview.value))
const issues = computed(() => props.video.blocked ? '请先结束字幕、翻译或导出。' : props.video.creation[props.mode])
watch(story, enabled => { if (enabled && profile.value === 'native') profile.value = 'compact' })
watch([script, storySeconds], () => { shots.value = []; question.value = answer.value = '' })
watch(() => props.video.storyHost, () => { question.value = answer.value = '' })
async function planWithAI() {
  const host = props.video.storyHost
  if (planning.value || !host || !script.value.trim()) return
  planning.value = true
  error.value = ''
  try {
    const result = await window.browser.planStory({ script: script.value, seconds: storySeconds.value,
      direction: continuity.value, host, reply: question.value ? question.value + '\n' + answer.value : '' })
    if (host !== props.video.storyHost) return
    if (!result) { error.value = '服务未返回可用分镜，可重试或按句拆分。'; return }
    question.value = result.question
    answer.value = ''
    if (result.shots.length) shots.value = result.shots
  } catch { error.value = '分镜服务不可用。' }
  finally { planning.value = false }
}
async function pick(kind: AssetType) {
  choosing.value = true
  error.value = ''
  try {
    const asset = await pickAsset(kind)
    if (typeof asset === 'string') { error.value = asset; return }
    if (asset?.kind === 'source') { source.value = asset; start.value = 0 }
    if (asset?.kind === 'photo') {
      photos.value = [asset, ...photos.value].slice(0, 8)
      photo.value = asset.id
    }
  } finally { choosing.value = false }
}
function startJob(pose = false, previewShot?: number) {
  if (pose ? canPreview.value : canRender.value) {
    send({ action: 'createClip', creation: pose ? preview.value : { ...edit.value, previewShot } })
  }
}
</script>

<template>
  <section class="creator" aria-label="创作参数">
    <fieldset :disabled="locked">
      <template v-if="!story">
        <label>动作从哪里开始？</label>
        <button class="pick" type="button" @click="pick('source')">{{ source ? source.name : '选择本地样片' }}</button>
        <div class="fields">
          <label>起点（秒）<input v-model.number="start" type="number" min="0" max="3600" step="0.1"></label>
          <label>片段<select v-model="motionSeconds"><option :value="2">2 秒</option><option :value="4">4 秒</option></select></label>
          <label>首帧主角<select v-model="anchor"><option :value="null">最大人物</option><option :value="0.2">靠左</option><option :value="0.5">居中</option><option :value="0.8">靠右</option></select></label>
        </div>
        <p>先看骨架是否跟对人。单人全身最稳，篮球、背景与镜头轨迹不会单独提取。</p>
      </template>
      <template v-else>
        <label for="story">想讲一个什么故事？</label>
        <textarea id="story" v-model="script" maxlength="1200" rows="4" placeholder="写下剧情，按句子或换行拆镜。拆好后可以逐镜改写。" />
        <div class="fields">
          <select v-model="storySeconds" aria-label="成片时长"><option v-for="n in [15, 20, 30]" :key="n" :value="n">{{ n }} 秒</option></select>
          <button type="button" :disabled="!script.trim()" @click="shots = splitStory(script, storySeconds)">按句拆分镜头</button>
        </div>
        <template v-if="video.storyHost">
          <p>可选 AI 编排。点击后将剧情、共用描述和回答发送到 {{ video.storyHost }}，不会发送照片或视频。</p>
          <label v-if="question">{{ question }}<textarea v-model="answer" maxlength="150" rows="2" placeholder="补充角色或场景" /></label>
          <button type="button" :disabled="!script.trim() || !!question && !answer.trim()" @click="planWithAI">{{ planning ? '正在编排…' : question ? '发送回答并编排' : '发送文字给 AI 编排' }}</button>
        </template>
        <div v-if="shots.length" class="shots">
          <div v-for="(_, i) in shots" :key="i" class="shot">
            <label :for="`scene-${i}`">镜头 {{ i+1 }}</label>
            <textarea :id="`scene-${i}`" v-model="shots[i]" rows="2" :aria-label="`镜头 ${i+1}`" />
            <button type="button" :aria-label="`试拍镜头 ${i+1}`" :disabled="!canRender" @click="startJob(false, i)">试拍</button>
          </div>
        </div>
        <p v-if="shots.length">已排 {{ shots.length }} 镜，按顺序硬切。可先试拍单镜。本次会话会复用参数未变的小片段，重启后清空。修改原剧情或时长会重置分镜。</p>
      </template>
      <label>{{ story ? '角色参考图（可选）' : '谁来演？' }}</label>
      <div class="fields">
        <select v-if="roles.length" v-model="photo" aria-label="本次使用的角色">
          <option value="">不使用参考图</option>
          <option v-for="item in roles" :key="item.id" :value="item.id">{{ item.name }}</option>
        </select>
        <button class="pick" type="button" @click="pick('photo')">{{ roles.length ? '添加角色' : '选择角色照片' }}</button>
      </div>
      <button v-if="photo" class="remember" type="button" @click="remember">{{ saved ? '从常用角色移除' : '记住此角色，供下次使用' }}</button>
      <p>使用本人或已获授权的清晰照片。记住角色只会保存本机文件路径，移动原图后需重新选择。</p>
      <textarea v-if="story" v-model="continuity" aria-label="统一角色与场景" rows="2" maxlength="160" placeholder="每个镜头共用的角色外观、场景与画风" />
      <textarea v-else v-model="prompt" aria-label="画面描述" rows="2" maxlength="380" placeholder="描述画面，如穿蓝色球衣的主角跃起扣篮，傍晚的室外球场" />
      <div class="fields">
        <label>画幅<select v-model="size"><option value="portrait">竖屏</option><option value="landscape">横屏</option></select></label>
        <label>资源档<select v-model="profile">
          <option value="compact">省内存草稿</option>
          <option value="detail">较大草稿</option>
          <option v-if="!story" value="native">480p 实验</option>
        </select></label>
        <label>计算设备<select v-model="cpu"><option :value="false">显卡优先</option><option :value="true">仅 CPU</option></select></label>
      </div>
      <div class="fields">
        <label v-if="!story" class="check"><input v-model="audio" type="checkbox">保留原声</label>
        <label>随机种子<input v-model.number="seed" type="number" min="0" max="4294967295"></label>
      </div>
      <p>{{ plan.size.join(' × ') }} · {{ plan.steps }} 步 · {{ plan.count }} 段串行{{ story ? ' · 无声' : '' }}。{{ cpu ? '仅 CPU 可能需要数小时。' : '显存不足时自动用 CPU 重试当前段，可能需要数小时。' }}</p>
      <p v-if="edit.profile === 'native'" class="notice">480p 逐秒生成，耗时和内存需求更高，尚未在 6 GB 显卡上验证。建议先看骨架，再试 2 秒。</p>
      <p v-else>草稿用于验证动作和资源消耗。低分辨率可能导致人物变形、颜色失真。</p>
    </fieldset>
    <p v-if="error" class="notice">{{ error }}</p>
    <p v-if="issues" class="notice">{{ issues }} <button v-if="!video.blocked" type="button" @click="send({action:'videoStatus'})">重新检测</button></p>
    <p v-if="story && shots.length && edit.prompts.some(t => t.length > 480 || !t.trim())" class="notice">每个镜头需有内容，加上共用描述不超过 480 字。</p>
    <div v-if="!video.busy" class="create-actions">
      <button v-if="!story" type="button" :disabled="!canPreview" @click="startJob(true)">预览骨架</button>
      <button type="button" class="primary" :disabled="!canRender" @click="startJob()">{{ story ? '生成并剪辑' : '生成动作短片' }}</button>
    </div>
    <button v-else type="button" :disabled="video.job?.phase === 'cancelling'" @click="send({ action: 'cancelGeneration' })">取消生成</button>
  </section>
</template>

<style scoped>
.creator,fieldset { display:grid; gap:12px; min-width:0 }
.creator { border:1px solid var(--line); background:#16212d; padding:20px; border-radius:14px }
fieldset { margin:0; border:0; padding:0 }
label { display:grid; gap:6px; min-width:0; font-size:13px }
p { margin:0; color:var(--muted); line-height:1.6; font-size:12px; overflow-wrap:anywhere; user-select:text }
.fields,.create-actions,.check { display:flex; align-items:center; gap:8px; min-width:0 }
.fields>* { flex:1; min-width:0 }
.fields>label { color:#c3d4df; font-size:12px }
input:not([type=checkbox]),select,textarea,button { border:1px solid #62768975; background:#101923; border-radius:7px; padding:9px; color:var(--text); font:inherit; font-size:13px; width:100%; min-width:0 }
textarea { resize:vertical; line-height:1.5; user-select:text }
input[type=checkbox] { accent-color:var(--ice); flex:none; height:16px; width:16px }
button.remember { background:none; justify-self:start; padding:0; width:auto; border:0; font-size:12px }
input:focus-visible,textarea:focus-visible,button:focus-visible,select:focus-visible { outline:2px solid var(--ice); outline-offset:2px }
button { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; background:#213442; color:var(--ice); font-weight:600 }
button.primary { background:var(--ice); color:var(--ink) }
button:enabled:hover { border-color:var(--ice); filter:brightness(1.12) }
button:disabled { opacity:.48 }
.shots { display:grid; gap:8px; max-height:230px; overflow-y:auto; padding-right:5px }
.shot { display:grid; grid-template-columns:48px minmax(0, 1fr) 52px; align-items:center; gap:6px }
.shot label { color:var(--ice); font-size:12px }
.notice { color:#ffd09e }
.notice button { width:auto; padding:3px 6px }
</style>
