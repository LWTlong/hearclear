<script setup lang="ts">
import { computed, nextTick, ref } from 'vue'
import type { BrowserState, Tab } from '../shared/browser'
import { address } from '../shared/policy.mjs'
import Icon from './AppIcon.vue'
import TranslationSettings from './TranslationSettings.vue'
import SiteLogin from './SiteLogin.vue'
import ExportBar from './ExportBar.vue'
import WorkbenchHome from './WorkbenchHome.vue'
import ComfyStudio from './ComfyStudio.vue'
import Transcript from './TranscriptPanel.vue'


const { send, subscribe, focusAddress, cancelExport, saveOriginal } = window.browser
const state = ref<BrowserState>({ tabs: [], active: 0, fullscreen: false })
const current = computed(() => state.value.tabs.find(t => t.id === state.value.active))
const home = computed(() => !current.value?.url && !current.value?.settings && !current.value?.browser)
const busy = computed(() => state.value.tabs.find(t => ['starting', 'running'].includes(t.workflow?.stage ?? '')))
const running = computed(() => !!busy.value && busy.value.id === current.value?.id)
const offline = computed(() => running.value || current.value?.workflow?.stage === 'done')
const media = computed(() => current.value?.media)
const failed = computed(() => ['failed', 'speechError'].includes(current.value?.subtitleStatus ?? ''))
const local = computed(() => current.value?.url.startsWith('hc-video:'))
const subtitleLabel = computed(() => {
  const tab = current.value
  if (!tab || tab.mode === 'off') return '翻译'
  return {
    line: '逐句翻译', waiting: '读字幕', missing: '识别当前声音', gap: tab.mode === 'original' ? '原文' : '双语', translating: '翻译中', failed: '翻译失败',
    listening: '识别中', speechError: '识别失败', silence: '静音段',
    live: '实时识别', awaitingAudio: '等待播放', restricted: '读取受限', lagging: '字幕滞后',
    ready: tab.mode === 'original' ? '原文' : '双语', chinese: '中文'
  }[tab.subtitleStatus]
})
const statusOnly = computed(() => current.value?.mode !== 'off' &&
  ['waiting', 'translating', 'listening', 'live', 'awaitingAudio', 'lagging'].includes(current.value?.subtitleStatus ?? ''))
const subtitleAction = computed(() => {
  const tab = current.value
  if (!tab || tab.mode === 'off') return '翻译字幕'
  if (statusOnly.value) return subtitleLabel.value
  if (tab.subtitleStatus === 'missing') return '识别当前声音'
  if (tab.subtitleStatus === 'restricted') return '打开本地视频文件'
  if (failed.value) return '重试本地翻译'
  return tab.mode === 'original' ? '切换到双语' : '切换到原文'
})
function toggleSubtitles() {
  const tab = current.value
  if (tab && tab.mode !== 'off') {
    if (tab.subtitleStatus === 'missing') return send({ action: 'live' })
    if (tab.subtitleStatus === 'restricted') return send({ action: 'local' })
    if (statusOnly.value) return
  }
  const original = tab?.mode === 'bilingual' && !failed.value
  send({ action: 'subtitles', mode: original ? 'original' : 'bilingual' })
}
const urlInput = ref<HTMLInputElement>()
const startInput = ref<HTMLInputElement>()
const draft = ref('')
const entry = ref('')
const editing = ref(false)
const invalid = ref(false)
const invalidEntry = ref(false)
const host = computed(() => current.value?.url ? new URL(current.value.url).hostname : '')
const links = [
  { title: 'YouTube', url: 'https://www.youtube.com/' },
  { title: 'AWS 学习', url: 'https://aws.amazon.com/architecture/back-to-basics/' },
  { title: 'TED Talks', url: 'https://www.ted.com/talks' }
]

function reset() {
  draft.value = local.value ? current.value?.title ?? '' : current.value?.url ?? ''
  editing.value = invalid.value = false
}
subscribe(next => {
  const changed = state.value.active !== next.active
  const tab = next.tabs.find(t => t.id === next.active)
  if (!changed && tab?.workflow?.stage === 'done' && tab.panel && !tab.editor && !tab.rows) tab.rows = current.value?.rows
  state.value = next
  if (changed || !editing.value) reset()
  if (changed) {
    entry.value = ''
    invalidEntry.value = false
  }
  if (changed) void nextTick(() => {
    document.querySelector('[aria-current="page"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    if (!current.value?.url) startInput.value?.focus()
  })
})
focusAddress(() => nextTick(() => { urlInput.value?.focus(); urlInput.value?.select() }))
function navigate(fromStart = false) {
  const url = address(fromStart ? entry.value : draft.value)
  if (!url) {
    if (fromStart) invalidEntry.value = true
    else invalid.value = true
    return
  }
  invalid.value = editing.value = false
  send({ action: 'open', url })
}
function title(tab: Tab) {
  return tab.title || (tab.url ? new URL(tab.url).hostname : tab.browser ? '新标签页' : '工作台')
}
function clock(seconds: number) {
  return `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`
}
</script>

<template>
  <ComfyStudio v-if="state.studio" :studio="state.studio" />
  <template v-else-if="current && !state.fullscreen">
    <WorkbenchHome v-if="home" :key="current.id" :state="state" />
    <header v-else>
      <div class="top">
        <Icon name="mark" />
        <nav aria-label="标签页">
          <div v-for="tab in state.tabs" :key="tab.id" class="tab" :class="{ selected: tab.id === current.id }" @auxclick.middle.prevent="send({ action: 'close', id: tab.id })">
            <button :aria-current="tab.id === current.id ? 'page' : undefined" :title="title(tab)" @click="send({ action: 'select', id: tab.id })">
              <Icon :name="tab.media?.playing ? 'play' : tab.url.startsWith('hc-video:') ? 'clip' : tab.url ? 'globe' : 'mark'" />
              <span>{{ title(tab) }}</span>
            </button>
            <button :aria-label="`关闭 ${title(tab)}`" @click="send({ action: 'close', id: tab.id })"><Icon name="close" /></button>
          </div>
        </nav>
        <button v-if="current.url.startsWith('https:') && !current.error" class="account" aria-label="网站账号" :aria-pressed="!!current.login" :disabled="current.loading" title="为当前 HTTPS 网站保存或填入账号密码" @click="send({ action: 'login', id: current.id })"><Icon name="key" />网站账号</button>
        <button :title="state.remoteHost && !offline ? `字幕文字将发往 ${state.remoteHost}` : '翻译设置'" aria-label="翻译设置" @click="send({ action: 'settings' })">
          <Icon name="settings" /><span v-if="state.remoteHost && !offline" class="remote">远程翻译 · {{ state.remoteHost }}</span>
        </button>
        <button title="新建标签页 (Ctrl+T)" aria-label="新建标签页" @click="send({ action: 'new' })"><Icon name="plus" /></button>
        <button v-if="state.exportStatus" class="job" :title="state.saving ? '取消导出' : '关闭提示'" @click="cancelExport()">
          <span aria-live="polite">{{ state.exportStatus }}</span><Icon name="close" />
        </button>
      </div>
      <div class="bar">
        <template v-if="!local && !current.settings">
          <button title="后退" aria-label="后退" :disabled="!current.back" @click="send({ action: 'back' })"><Icon name="back" /></button>
          <button title="前进" aria-label="前进" :disabled="!current.forward" @click="send({ action: 'forward' })"><Icon name="forward" /></button>
          <button :aria-label="current.loading ? '停止加载' : '刷新'" :disabled="!current.url" @click="send({ action: current.loading ? 'stop' : 'reload' })"><Icon :name="current.loading ? 'close' : 'reload'" /></button>
        </template>
        <button title="主页" aria-label="主页" @click="send({ action: 'home' })"><Icon name="home" /></button>
        <button title="打开本地视频 (Ctrl+O)" aria-label="打开本地视频" @click="send({ action: 'local' })"><Icon name="folder" /></button>
        <span v-if="local || current.settings" class="file-name">{{ current.title }}</span>
        <form v-else class="address" :class="{ invalid, loading: current.loading }" @submit.prevent="navigate()">
          <Icon :name="!editing && current.url.startsWith('https:') && !current.error ? 'lock' : 'globe'" />
          <input ref="urlInput" v-model="draft" autocomplete="off" spellcheck="false" aria-label="地址栏" :aria-invalid="invalid" placeholder="输入网址 (Ctrl+L)" @focus="editing = true; urlInput?.select()" @input="invalid = false" @blur="reset" @keydown.esc="reset(); urlInput?.blur()" />
          <small v-if="invalid" role="alert">请输入有效的 HTTP 或 HTTPS 网址</small>
        </form>
        <div v-if="!current.settings" class="media" :class="{ found: media }" role="status">
          <template v-if="media">
            <Icon :name="media.playing ? 'play' : 'pause'" />
            <span>{{ clock(media.seconds) }}</span><span>{{ media.rate }}×</span>
            <Icon name="captions" />
            <span v-if="state.cpuFallback && current.mode !== 'off' && !current.speech && ['live','listening','lagging'].includes(current.subtitleStatus)" title="显卡识别失败，已在本机使用 CPU。切换模型或重启后会重新检测。">已切至 CPU</span>
            <template v-if="running">整片翻译 {{ current.workflow?.done }} / {{ current.workflow?.total }}</template>
            <template v-else-if="current.workflow?.stage === 'done'">整片已译</template>
            <template v-else-if="current.captions?.part === 'ad'">广告播放中 · 等待正片</template>
            <template v-else-if="current.captions?.reason === 'LOGIN_REQUIRED'">YouTube 要求验证身份</template>
            <template v-else-if="current.captions && ['UNPLAYABLE','MEDIA_ERROR'].includes(current.captions.reason)">YouTube 播放中断</template>
            <template v-else-if="current.captions?.render === '等待画面'">等待播放器画面</template>
            <template v-else-if="current.subtitleStatus === 'gap' && current.mode !== 'off'">当前区间暂无字幕</template>
            <template v-else-if="current.captions?.total">
              {{ current.captions.source === 'transcript' ? '文字稿' : '网页字幕' }} · {{ current.mode === 'original' ? '原文' : current.subtitleStatus === 'chinese' ? '已有中文' : current.subtitleStatus === 'failed' ? '翻译失败' : current.subtitleStatus !== 'ready' ? '正在翻译' : current.futureLines ? `已预译 ${current.futureLines} 句` : '已就绪' }}
            </template>
            <template v-else-if="current.checking">核对两段声音，请保持 1× 播放</template>
            <template v-else-if="current.rebuffer">独立预读未通过 · 可用网页缓冲</template>
            <template v-else-if="current.inline && current.checks?.read.state === 'unknown' && current.checks.read.at">{{ current.checks.read.reason }}</template>
            <template v-else-if="current.mismatch">预读未通过 · 可识别当前声音</template>
            <template v-else-if="current.candidate === 'mixed'">已匹配视频</template>
            <template v-else-if="current.candidate">{{ media.playing && media.rate === 1 ? '可比对当前声音' : '请先以 1× 播放' }}</template>
            <template v-else-if="current.mode !== 'off' && current.subtitleStatus === 'missing'">{{ state.remoteHost ? '无法预读 · 远程译文' : '暂无法预读 · 仅本机处理' }}</template>
            <template v-else-if="current.mode !== 'off' && current.subtitleStatus === 'restricted'">无法单独读取声音 · 可打开 MP4</template>
            <template v-else-if="current.mode !== 'off' && current.subtitleStatus === 'awaitingAudio'">{{ media.playing ? '未预读 · 正在缓冲音频' : '未预读 · 已暂停采集 · 播放后自动继续' }}</template>
            <template v-else-if="current.mode !== 'off' && ['live', 'lagging'].includes(current.subtitleStatus)">{{ media.playing ? '未预读 · 字幕可能滞后' : '未预读 · 已暂停采集' }}</template>
            <template v-else-if="current.mode !== 'off' && current.subtitleStatus === 'line'">未预读 · 跟随网页字幕</template>
            <template v-else-if="current.speech">{{ state.cpuFallback ? '已切至 CPU' : current.speech.backend.toUpperCase() }} · 已预译 {{ current.speech.ahead }} 秒</template>
            <template v-else-if="current.futureLines">{{ media.tracks ? `${media.tracks} 条字幕轨` : '网页字幕' }} · 已预译 {{ current.futureLines }} 句</template>
            <template v-else>{{ media.tracks ? `${media.tracks} 条字幕轨` : '无字幕轨' }}</template>
          </template>
          <template v-else><Icon name="captions" />{{ current.captions?.reason === 'LOGIN_REQUIRED' ? 'YouTube 要求验证身份' : current.captions?.reason === 'UNPLAYABLE' ? 'YouTube 播放中断' : current.url ? '未检测到视频' : '等待视频' }}</template>
        </div>
        <button v-if="local && media?.duration" class="player" :disabled="state.saving || !!busy" :aria-pressed="!!current.editor" title="导出完整字幕或制作硬字幕片段" @click="send({ action: 'editor', id: current.id, open: !current.editor })">导出</button>
        <button v-if="current.rebuffer && media" class="player inline" title="重新加载当前播放器并恢复进度，仅在内存中读取它收到的公开 MP4 数据。网页按原有会话加载视频。" @click="send({action:'rebuffer'})">重新缓冲并预译</button>
        <button v-if="current.candidate && media" class="player inline" :disabled="current.candidate !== 'mixed' && (!media.playing || media.rate !== 1)" :title="current.candidate === 'mixed' ? '授权分段读取当前播放器的公开视频，在原页提前翻译，不携带登录信息' : current.candidate === 'cache' ? '授权核对两段当前视频声音，仅使用播放器已缓存的公开音频分片预译' : '授权短暂采集此视频声音，核对候选音轨，匹配后在原页预译'" @click="send({ action: 'inline' })">{{ current.candidate === 'mixed' ? '原页预译' : current.candidate === 'cache' ? '核对缓存并预译' : '核对音轨并预译' }}</button>
        <button v-if="current.player === 'playing' && current.canSave" class="player" :disabled="state.saving" @click="saveOriginal(current.id)">保存原片</button>
        <button v-if="current.player" class="player" :title="current.player === 'available' ? '我有权使用此视频，允许在内置播放器分段读取同源 MP4 并本地预译' : '保留进度和倍速，返回网页播放器'" @click="send({ action: 'player' })">
          {{ current.player === 'available' ? '用内置播放器预译' : current.player === 'opening' ? '取消切换' : current.player === 'failed' ? '切换失败 · 重试' : '返回网页' }}
        </button>
        <button v-if="current.buffering" title="跳过字幕等待，识别将在后台继续" @click="send({ action: 'playNow' })">立即播放</button>
        <select v-if="!running && !current.imported && media && (current.captions || !media.tracks || current.inline || (current.mode !== 'off' && ['missing', 'live', 'awaitingAudio', 'lagging'].includes(current.subtitleStatus)))" class="language" aria-label="视频原声语言" :value="current.language" @change="send({ action: 'language', language: ($event.target as HTMLSelectElement).value as Tab['language'] })">
          <option value="auto">{{ current.detected ? `自动 · ${{ en: '英语', ja: '日语', ko: '韩语' }[current.detected]}` : '自动' }}</option><option value="en">英语</option><option value="ja">日语</option><option value="ko">韩语</option>
        </select>
        <button v-if="media || current.panel" class="panel-button" aria-label="字幕记录" :aria-pressed="!!current.panel && !current.editor && !current.login" title="搜索字幕、点击回看" @click="send({ action: 'panel' })"><Icon name="transcript" /><span>字幕记录</span></button>
        <button v-if="running" class="player" @click="send({ action: 'cancelWorkflow' })">取消整片翻译</button>
        <div v-else-if="media || current.mode !== 'off'" class="translation" :class="{ on: current.mode !== 'off', failed: failed && current.mode !== 'off' }">
          <button :aria-label="subtitleAction" :disabled="statusOnly" :title="current.mode !== 'off' && failed ? '请检查视频音轨、本地模型和运行路径，点击重试' : subtitleAction" @click="toggleSubtitles">
            <Icon name="mark" /><span aria-live="polite">{{ subtitleLabel }}</span>
          </button>
          <button v-if="current.mode !== 'off'" title="停止翻译并恢复网页字幕" aria-label="停止翻译" @click="send({ action: 'subtitles', mode: 'off' })"><Icon name="close" /></button>
        </div>
      </div>
    </header>
    <SiteLogin v-if="current.login && !current.error" :key="current.id" :id="current.id" :site="current.login" />
    <Transcript v-else-if="current.panel && !current.editor && !current.error" :key="current.id" :tab="current" :local="!!local" :label="subtitleLabel" :running="running" :blocked="!!busy || !!state.saving" :comfy="!!state.comfy" @translate="toggleSubtitles" @export="send({ action: 'editor', id: current.id, open: true })" />
    <TranslationSettings v-if="current.settings" :locked="!!busy || !!state.saving" />
    <main v-else-if="current.browser && !current.url" class="start">
      <div class="intro">
        <h1><Icon name="mark" />HearClear</h1>
        <p class="tagline">边看边译，随时回听每一句</p>
        <form class="entry" :class="{ invalid: invalidEntry }" @submit.prevent="navigate(true)">
          <Icon name="link" />
          <input ref="startInput" v-model="entry" aria-label="视频或网页链接" placeholder="粘贴视频链接，或输入网站地址" spellcheck="false" autocomplete="off" :aria-invalid="invalidEntry" @input="invalidEntry = false" @keydown.esc="entry = ''; invalidEntry = false" />
          <button aria-label="打开网址" :disabled="!entry.trim()"><Icon name="forward" /></button>
        </form>
        <p v-if="invalidEntry" role="alert">请输入有效的 HTTP 或 HTTPS 网址</p>
        <div class="links">
          <button v-for="link in links" :key="link.url" @click="send({ action: 'open', url: link.url })">{{ link.title }}<Icon name="forward" /></button>
        </div>
      </div>
    </main>
    <main v-else-if="current.error" class="error">
      <Icon name="globe" /><h2>无法打开 {{ host }}</h2>
      <p>{{ current.error }}</p><button @click="send({ action: 'reload' })">重新加载</button>
    </main>
  </template>
  <template v-for="tab in state.tabs" :key="tab.id">
    <ExportBar v-if="tab.editor && tab.media?.duration && !tab.error" v-show="tab.id === state.active && !state.fullscreen"
      :id="tab.id" :initial="tab.editor" :duration="tab.media.duration" :saving="!!state.saving || !!busy" :imported="tab.imported"
      @close="send({ action: 'editor', id: tab.id, open: false })" />
  </template>
</template>
