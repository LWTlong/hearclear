<script setup lang="ts">
import { computed, ref } from 'vue'
import type { BrowserState, ComfyStudioProfile, Tab } from '../shared/browser'
import Icon from './AppIcon.vue'
import VideoGeneration from './VideoGeneration.vue'

const props = defineProps<{ state: BrowserState }>()
const { send, cancelExport } = window.browser
const language = ref<Tab['language']>('auto')
const generation = ref(false)
const profile = ref<ComfyStudioProfile>()
const studioProfile = computed(() => profile.value ?? (props.state.hardware && props.state.hardware.total > 8192 ? 'balanced' : 'compact'))
const studioBlocked = computed(() => props.state.video?.blocked || props.state.video?.busy)
function toggleGeneration() {
  generation.value = !generation.value
  if (generation.value) send({ action: 'videoStatus' })
}
const pending = computed(() => props.state.tabs.find(t => ['starting','running'].includes(t.workflow?.stage ?? '')))
const opened = computed(() => props.state.tabs.filter(t => t.id !== props.state.active && (t.url || t.settings || t.browser)))
function launch(task: 'watch' | 'comfy' | 'srt' | 'mp4') { send({ action:'launch', task, language:language.value }) }
</script>

<template>
  <main class="studio">
    <div class="mast">
      <h1><Icon name="mark" />HearClear</h1>
      <button v-if="state.video" class="generation-toggle" @click="toggleGeneration"><Icon :name="generation ? 'back' : 'clip'" />{{ generation ? '工作台主页' : state.video.busy ? '查看生成进度' : '生成视频' }}</button>
      <button aria-label="网页浏览" @click="send({ action:'browser' })"><Icon name="globe" />网页浏览</button>
      <button aria-label="打开本地视频" title="仅打开视频 (Ctrl+O)" @click="send({ action:'local' })"><Icon name="folder" />打开视频</button>
      <button aria-label="翻译设置" title="翻译设置" @click="send({ action:'settings' })"><Icon name="settings" /></button>
      <button aria-label="新建标签页" title="新工作台 (Ctrl+T)" @click="send({ action:'new' })"><Icon name="plus" /></button>
      <button v-if="state.tabs.length > 1" aria-label="关闭工作台" title="关闭工作台 (Ctrl+W)" @click="send({ action:'close', id:state.active })"><Icon name="close" /></button>
      <button v-if="state.exportStatus" :title="state.saving ? '取消导出' : '关闭提示'" class="job" @click="cancelExport()">{{ state.exportStatus }}<Icon name="close" /></button>
    </div>
    <KeepAlive><VideoGeneration v-if="generation && state.video" :video="state.video" :device="state.hardware" /></KeepAlive>
    <section v-if="!generation || !state.video" class="desk">
      <section class="create-studio" aria-labelledby="create-studio-title">
        <div class="create-copy">
          <Icon name="clip" />
          <div>
            <h3 id="create-studio-title">ComfyUI 创作工作台</h3>
            <p>{{ !state.studioAvailable ? '需要安装便携版 ComfyUI 运行环境。' : studioBlocked ? '结束当前翻译、导出或生成任务后即可进入。' : '自由编辑节点与模型。低显存机器可先用「生成视频」里的动作复刻。' }}</p>
          </div>
        </div>
        <div class="create-controls">
          <label for="comfy-resource-profile">资源档</label>
          <select id="comfy-resource-profile" :value="studioProfile" :disabled="!state.studioAvailable" @change="profile = ($event.target as HTMLSelectElement).value as ComfyStudioProfile">
            <option value="compact">低显存</option><option value="balanced">均衡</option>
          </select>
          <button class="primary" type="button" :disabled="!state.studioAvailable || studioBlocked" @click="send({ action: 'openComfyStudio', profile: studioProfile })">打开 ComfyUI <Icon name="forward" /></button>
        </div>
      </section>
      <div class="hero">
        <div class="workflow-name"><Icon name="mark" />ComfyUI 本地工作流</div>
        <h2>整片翻译</h2>
        <p>选择本地 MP4，生成可搜索、可导出的双语字幕。</p>
        <div class="controls">
          <label>原声<select v-model="language" aria-label="整片原声语言"><option value="auto">自动识别</option><option value="ja">日语</option><option value="en">英语</option><option value="ko">韩语</option></select></label>
          <button v-if="pending" class="primary" @click="send({ action:'select',id:pending.id })">查看翻译进度 <Icon name="forward" /></button>
          <button v-else class="primary" :disabled="!state.comfy || state.saving || state.video?.busy" @click="launch('comfy')"><Icon name="folder" />选择视频并翻译</button>
        </div>
        <p v-if="!state.comfy" class="notice">未找到 ComfyUI 运行环境，仍可使用下方的边看边译。</p>
        <p v-else-if="state.video?.busy" class="notice">视频生成完成后可开始整片翻译。</p>
        <p v-else-if="state.saving" class="notice">当前导出完成后可开始整片翻译。</p>
      </div>
      <div class="engine">
        <span><Icon name="mark" />{{ state.cpu ? '仅 CPU' : state.hardware?.name ?? '本机自动调度' }}<template v-if="state.hardware && !state.cpu"> · {{ Math.round(state.hardware.total / 1024) }} GB</template></span>
        <span>Whisper {{ state.model === 'turbo' ? 'Large V3 Turbo' : 'Small' }} <Icon name="forward" /> Hy-MT3 1.8B</span>
      </div>
      <div class="line"><h3>常用工具</h3><button v-if="state.demo" @click="send({action:'demo'})"><Icon name="play" />试播无字幕样片</button></div>
      <div class="actions">
        <button aria-label="翻译本地视频" @click="launch('watch')"><Icon name="play" /><strong>翻译本地视频</strong><small>{{ state.remoteHost ? '边看边译 · 使用远程翻译' : '边看边译 · 按进度预读' }}</small></button>
        <button :disabled="!!pending || state.saving || state.video?.busy" @click="launch('srt')"><Icon name="captions" /><strong>提取字幕</strong><small>保存 SRT 或 WebVTT</small></button>
        <button :disabled="!!pending || state.saving || state.video?.busy" @click="launch('mp4')"><Icon name="clip" /><strong>剪辑与压制</strong><small>片段拼接 · 硬字幕 MP4</small></button>
        <button @click="send({action:'settings'})"><Icon name="settings" /><strong>术语与模型</strong><small>术语库 · 模型与服务</small></button>
      </div>
      <div v-if="opened.length" class="open-list">
        <h3>已打开</h3>
        <button v-for="tab of opened" :key="tab.id" @click="send({action:'select',id:tab.id})">
          <Icon :name="tab.settings?'settings':tab.url.startsWith('hc-video:')?'clip':'globe'" /><span>{{ tab.title || '网页浏览' }}</span>
          <small v-if="tab.workflow">{{ tab.workflow.stage === 'done' ? '已完成' : `${tab.workflow.done} / ${tab.workflow.total}` }}</small><Icon name="forward" />
        </button>
      </div>
    </section>
  </main>
</template>

<style scoped>
.studio { height:100vh; overflow:auto; scrollbar-width:thin; background:linear-gradient(135deg,#14222f 0%,var(--ink) 54%); user-select:none }
.mast,.mast button,.engine,.engine span,.line,.line button,.controls,.controls label,.workflow-name,.open-list button { display:flex;align-items:center;gap:9px }
.mast { position:sticky;top:0;z-index:1;height:54px;padding:0 164px 0 30px;background:var(--ink);border-bottom:1px solid var(--line);-webkit-app-region:drag }
.mast h1 { margin-right:auto;gap:10px;font-size:20px;letter-spacing:-.04em }
.mast button { -webkit-app-region:no-drag;color:#c4d2e0;font-size:13px;white-space:nowrap }
.mast .generation-toggle { color:var(--ice);border:1px solid #73c8bb50;border-radius:8px;padding:5px 10px }
.mast .generation-toggle:hover { background:#213b41 }
.mast .job { display:block;overflow:hidden;text-overflow:ellipsis;color:var(--ice) }
.desk { width:min(1024px,90%);margin:clamp(18px,5vh,52px) auto clamp(16px,5vh,48px) }
.create-studio { display:flex;align-items:center;justify-content:space-between;gap:20px;margin-bottom:16px;padding:17px 24px;border:1px solid #73c8bb45;border-radius:14px;background:#142833 }
.create-copy,.create-controls { display:flex;align-items:center;gap:12px }
.create-copy .icon { width:24px;height:24px;color:var(--ice);flex-shrink:0 }
.create-copy p { margin:2px 0 0;color:var(--muted);font-size:12px }
.create-controls { flex-shrink:0;font-size:12px;color:var(--muted) }
.create-controls select { border:1px solid var(--line);border-radius:6px }
.create-controls .primary { display:flex;align-items:center;white-space:nowrap }
.hero { border-radius:22px;padding:clamp(24px,5.2vh,52px) clamp(26px,4.1vw,56px);background:linear-gradient(90deg,#101f30 2%,#101f30ee 32%,#101f3066 56%,transparent 80%),url('./sound.svg') right center / 76% 100% no-repeat,#101f30;box-shadow:inset 0 0 0 1px var(--line),0 16px 44px #060e182b }
.workflow-name { font-size:14px;color:var(--ice);font-weight:550 }
h2 { font-size:clamp(32px,4vw,50px);line-height:1.15;font-weight:600;margin:16px 0 12px;letter-spacing:.015em }
p { color:#c3d4df;line-height:1.7 }
.controls { margin-top:clamp(18px,4vh,36px);gap:14px }
.controls label { font-size:13px;color:#c6d6e2;border:1px solid #bcd7eb42;height:42px;border-radius:10px;padding:0 10px 0 14px;background:#101c2bd9 }
select { color:var(--text);font:inherit;border:0;background:var(--ink);padding:5px 4px;cursor:pointer }
.primary { height:42px;border-radius:10px;background:var(--ice);color:var(--ink);font-weight:600;padding:0 20px;gap:9px }
.primary:enabled:hover { background:#a7f4e6;color:#0d2531 }
.primary:focus-visible { outline:2px solid white;outline-offset:3px }
.notice { margin-top:12px;color:#ffd09e;font-size:12px }
.engine,.line { justify-content:space-between }
.engine { color:var(--muted);font-size:13px;margin:16px 6px 0;gap:12px }
.engine .icon { width:15px }
.line,.open-list { margin-top:clamp(20px,5vh,54px) }
.line button { font-size:13px;color:var(--ice) }
h3 { font-weight:550;font-size:17px;margin:0 }
.actions { margin-top:12px;background:#16212dcc;box-shadow:none }
.actions button { padding:16px 20px }
.open-list button { margin-top:8px;width:100%;gap:14px;height:40px;text-align:left;color:#c7d8e4;border-bottom:1px solid var(--line) }
.open-list button span { margin-right:auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap }
@media(max-width:950px),(max-height:620px) {
  .mast { height:42px;padding-left:16px;gap:3px }.desk { width:94%;margin-block:16px }.hero { padding:22px 28px;border-radius:16px }
  h2 { font-size:34px;margin:9px 0 }.controls { margin-top:16px }.actions button { padding:10px }.actions { margin-top:6px }.engine { font-size:12px;margin-top:10px }.line { margin-top:16px }
}
@media(max-height:540px) {
  .desk { margin-block:12px }
  .create-studio { margin-bottom:8px;padding:8px 20px }
  .create-controls .primary { height:34px }
  .hero { padding-block:13px }
  .line { margin-top:12px }
}
</style>
