<script setup lang="ts">
import { computed, nextTick, ref } from 'vue'
import type { BrowserState, Tab } from '../shared/browser'
import { address } from '../shared/policy.mjs'
import Icon from './AppIcon.vue'
import TranslationSettings from './TranslationSettings.vue'
import ExportBar from './ExportBar.vue'
import Transcript from './TranscriptPanel.vue'


const { send, subscribe, focusAddress, cancelExport, saveOriginal } = window.browser
const state = ref<BrowserState>({ tabs: [], active: 0, fullscreen: false })
const current = computed(() => state.value.tabs.find(t => t.id === state.value.active))
const media = computed(() => current.value?.media)
const failed = computed(() => ['failed', 'speechError'].includes(current.value?.subtitleStatus ?? ''))
const local = computed(() => current.value?.url.startsWith('hc-video:'))
const subtitleLabel = computed(() => {
  const tab = current.value
  if (!tab || tab.mode === 'off') return '翻译'
  return {
    line: '逐句翻译', waiting: '读字幕', missing: '识别当前声音', translating: '翻译中', failed: '翻译失败',
    listening: '识别中', speechError: '识别失败', silence: '静音段',
    live: '实时识别', awaitingAudio: '等待播放', restricted: '读取受限', lagging: '字幕滞后',
    ready: tab.mode === 'original' ? '原文' : '双语', chinese: '中文'
  }[tab.subtitleStatus]
})
const subtitleAction = computed(() => {
  const tab = current.value
  if (!tab || tab.mode === 'off') return '翻译字幕'
  if (tab.subtitleStatus === 'missing') return '识别当前声音'
  if (tab.subtitleStatus === 'restricted') return '打开本地视频文件'
  if (['live', 'awaitingAudio', 'lagging'].includes(tab.subtitleStatus)) return '停止实时识别'
  if (failed.value) return '重试本地翻译'
  return tab.mode === 'original' ? '切换到双语' : '切换到原文'
})
function toggleSubtitles() {
  const tab = current.value
  if (tab && tab.mode !== 'off') {
    if (tab.subtitleStatus === 'missing') return send({ action: 'live' })
    if (tab.subtitleStatus === 'restricted') return send({ action: 'local' })
    if (['live', 'awaitingAudio', 'lagging'].includes(tab.subtitleStatus)) return send({ action: 'subtitles', mode: 'off' })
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
focusAddress(() => { urlInput.value?.focus(); urlInput.value?.select() })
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
  return tab.title || (tab.url ? new URL(tab.url).hostname : '新标签页')
}
function clock(seconds: number) {
  return `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`
}
</script>

<template>
  <template v-if="current && !state.fullscreen">
    <header>
      <div class="top">
        <Icon name="mark" />
        <nav aria-label="标签页">
          <div v-for="tab in state.tabs" :key="tab.id" class="tab" :class="{ selected: tab.id === current.id }" @auxclick.middle.prevent="send({ action: 'close', id: tab.id })">
            <button :aria-current="tab.id === current.id ? 'page' : undefined" :title="title(tab)" @click="send({ action: 'select', id: tab.id })">
              <Icon :name="tab.media?.playing ? 'play' : tab.url ? 'globe' : 'mark'" />
              <span>{{ title(tab) }}</span>
            </button>
            <button :aria-label="`关闭 ${title(tab)}`" @click="send({ action: 'close', id: tab.id })"><Icon name="close" /></button>
          </div>
        </nav>
        <button :title="state.remoteHost ? `字幕文字将发往 ${state.remoteHost}` : '翻译设置'" aria-label="翻译设置" @click="send({ action: 'settings' })"><Icon name="settings" /><span v-if="state.remoteHost" class="remote">远程翻译 · {{ state.remoteHost }}</span></button>
        <button title="新建标签页 (Ctrl+T)" aria-label="新建标签页" @click="send({ action: 'new' })"><Icon name="plus" /></button>
        <button v-if="state.exportStatus" class="job" :title="state.saving ? '取消导出' : '关闭提示'" @click="cancelExport()">
          <span aria-live="polite">{{ state.exportStatus }}</span><Icon name="close" />
        </button>
      </div>
      <div class="bar">
        <button title="后退" aria-label="后退" :disabled="!current.back" @click="send({ action: 'back' })"><Icon name="back" /></button>
        <button title="前进" aria-label="前进" :disabled="!current.forward" @click="send({ action: 'forward' })"><Icon name="forward" /></button>
        <button :aria-label="current.loading ? '停止加载' : '刷新'" :disabled="!current.url" @click="send({ action: current.loading ? 'stop' : 'reload' })"><Icon :name="current.loading ? 'close' : 'reload'" /></button>
        <button title="主页" aria-label="主页" @click="send({ action: 'home' })"><Icon name="home" /></button>
        <button title="打开本地视频 (Ctrl+O)" aria-label="打开本地视频" @click="send({ action: 'local' })"><Icon name="folder" /></button>
        <form class="address" :class="{ invalid, loading: current.loading }" @submit.prevent="navigate()">
          <Icon :name="!editing && current.url.startsWith('https:') && !current.error ? 'lock' : 'globe'" />
          <input ref="urlInput" v-model="draft" autocomplete="off" spellcheck="false" aria-label="地址栏" :aria-invalid="invalid" placeholder="输入网址 (Ctrl+L)" @focus="editing = true; urlInput?.select()" @input="invalid = false" @blur="reset" @keydown.esc="reset(); urlInput?.blur()" />
          <small v-if="invalid" role="alert">请输入有效的 HTTP 或 HTTPS 网址</small>
        </form>
        <div class="media" :class="{ found: media }" role="status">
          <template v-if="media">
            <Icon :name="media.playing ? 'play' : 'pause'" />
            <span>{{ clock(media.seconds) }}</span><span>{{ media.rate }}×</span>
            <Icon name="captions" />
            <span v-if="state.cpuFallback && current.mode !== 'off' && !current.speech && ['live','listening','lagging'].includes(current.subtitleStatus)" title="显卡识别失败，已在本机使用 CPU。切换模型或重启后会重新检测。">已切至 CPU</span>
            <template v-if="current.checking">核对两段声音，请保持 1× 播放</template>
            <template v-else-if="current.mismatch">预读未通过 · 可识别当前声音</template>
            <template v-else-if="current.candidate && current.candidate !== 'mixed'">{{ media.playing && media.rate === 1 ? '可比对当前声音' : '请先以 1× 播放' }}</template>
            <template v-else-if="current.mode !== 'off' && current.subtitleStatus === 'missing'">无可读字幕 · {{ state.remoteHost ? '本地识别，远程翻译' : '仅本机处理' }}</template>
            <template v-else-if="current.mode !== 'off' && current.subtitleStatus === 'restricted'">无法单独读取声音 · 可打开 MP4</template>
            <template v-else-if="current.mode !== 'off' && current.subtitleStatus === 'awaitingAudio'">{{ media.playing ? '正在缓冲音频' : '已暂停采集' }}</template>
            <template v-else-if="current.mode !== 'off' && ['live', 'lagging'].includes(current.subtitleStatus)">{{ media.playing ? '字幕可能滞后' : '已暂停采集' }}</template>
            <template v-else-if="current.mode !== 'off' && current.subtitleStatus === 'line'">使用播放器当前字幕</template>
            <template v-else-if="current.speech">{{ state.cpuFallback ? '已切至 CPU' : current.speech.backend.toUpperCase() }} · 已预译 {{ current.speech.ahead }} 秒</template>
            <template v-else>{{ media.tracks ? `${media.tracks} 条字幕轨` : '无字幕轨' }}</template>
          </template>
          <template v-else><Icon name="captions" />{{ current.url ? '未检测到视频' : '等待视频' }}</template>
        </div>
        <button v-if="local && media?.duration" class="player" :disabled="state.saving" :aria-pressed="!!current.editor" title="导出完整字幕或制作硬字幕片段" @click="send({ action: 'editor', id: current.id, open: !current.editor })">导出</button>
        <button v-if="current.candidate && media" class="player inline" :disabled="current.candidate !== 'mixed' && (!media.playing || media.rate !== 1)" :title="current.candidate === 'mixed' ? '授权分段读取当前同源视频，在原页提前翻译' : '授权短暂采集此视频声音，核对同源音轨，匹配后在原页预译'" @click="send({ action: 'inline' })">{{ current.candidate === 'mixed' ? '原页预译' : '核对音轨并预译' }}</button>
        <button v-if="current.player === 'playing' && current.canSave" class="player" :disabled="state.saving" @click="saveOriginal(current.id)">保存原片</button>
        <button v-if="current.player" class="player" :title="current.player === 'available' ? '我有权使用此视频，允许在内置播放器分段读取同源 MP4 并本地预译' : '保留进度和倍速，返回网页播放器'" @click="send({ action: 'player' })">
          {{ current.player === 'available' ? '用内置播放器预译' : current.player === 'opening' ? '取消切换' : current.player === 'failed' ? '切换失败 · 重试' : '返回网页' }}
        </button>
        <button v-if="current.buffering" title="跳过字幕等待，识别将在后台继续" @click="send({ action: 'playNow' })">立即播放</button>
        <select v-if="media && !media.tracks" class="language" aria-label="视频原声语言" :value="current.language" @change="send({ action: 'language', language: ($event.target as HTMLSelectElement).value as Tab['language'] })">
          <option value="en">英语</option><option value="ja">日语</option><option value="ko">韩语</option><option value="auto">自动</option>
        </select>
        <button v-if="media || current.panel" class="panel-button" aria-label="字幕记录" :aria-pressed="!!current.panel && !current.editor" title="搜索字幕、点击回看" @click="send({ action: 'panel' })"><Icon name="transcript" /><span>字幕记录</span></button>
        <div v-if="media || current.mode !== 'off'" class="translation" :class="{ on: current.mode !== 'off', failed: failed && current.mode !== 'off' }">
          <button :aria-label="subtitleAction" :title="current.mode !== 'off' && failed ? '请检查视频音轨、本地模型和运行路径，点击重试' : subtitleAction" @click="toggleSubtitles">
            <Icon name="mark" /><span aria-live="polite">{{ subtitleLabel }}</span>
          </button>
          <button v-if="current.mode !== 'off'" title="停止翻译并恢复网页字幕" aria-label="停止翻译" @click="send({ action: 'subtitles', mode: 'off' })"><Icon name="close" /></button>
        </div>
      </div>
    </header>
    <Transcript v-if="current.panel && !current.editor && !current.error" :key="current.id" :tab="current" :local="!!local" :label="subtitleLabel" @translate="toggleSubtitles" @export="send({ action: 'editor', id: current.id, open: true })" />
    <TranslationSettings v-if="current.settings" />
    <main v-else-if="!current.url" class="start">
      <div class="intro">
        <h1><Icon name="mark" />HearClear</h1>
        <p class="tagline">边看边译，随时回听每一句</p>
        <form class="entry" :class="{ invalid: invalidEntry }" @submit.prevent="navigate(true)">
          <Icon name="link" />
          <input ref="startInput" v-model="entry" aria-label="视频或网页链接" placeholder="粘贴视频链接，或输入网站地址" spellcheck="false" autocomplete="off" :aria-invalid="invalidEntry" @input="invalidEntry = false" @keydown.esc="entry = ''; invalidEntry = false" />
          <button aria-label="打开网址" :disabled="!entry.trim()"><Icon name="forward" /></button>
        </form>
        <p v-if="invalidEntry" role="alert">请输入有效的 HTTP 或 HTTPS 网址</p>
        <div class="actions">
          <button @click="send({ action: 'launch', task: 'watch' })"><Icon name="mark" /><strong>翻译本地视频</strong><small>打开 MP4 · 双语对照</small></button>
          <button @click="send({ action: 'launch', task: 'srt' })"><Icon name="captions" /><strong>提取字幕</strong><small>生成 SRT 或 WebVTT</small></button>
          <button @click="send({ action: 'launch', task: 'mp4' })"><Icon name="clip" /><strong>剪辑与压制</strong><small>拼接片段 · 硬字幕 MP4</small></button>
          <button @click="send({ action: 'settings' })"><Icon name="settings" /><strong>术语与模型</strong><small>个人词库 · 翻译服务</small></button>
        </div>
        <div class="links">
          <button v-if="state.demo" class="demo" @click="send({ action: 'demo' })"><Icon name="play" />试播无字幕样片</button>
          <button class="open-file" title="打开 MP4 (Ctrl+O)" @click="send({ action: 'local' })"><Icon name="folder" />打开视频</button>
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
      :id="tab.id" :initial="tab.editor" :duration="tab.media.duration" :saving="!!state.saving" :imported="tab.imported"
      @close="send({ action: 'editor', id: tab.id, open: false })" />
  </template>
</template>
