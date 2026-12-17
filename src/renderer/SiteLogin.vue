<script setup lang="ts">
import { ref } from 'vue'
import type { LoginAction, LoginResult, Tab } from '../shared/browser'
import Icon from './AppIcon.vue'
const props = defineProps<{ id: number; site: NonNullable<Tab['login']> }>()
const editing = ref(!props.site.saved)
const username = ref(''), password = ref('')
const busy = ref(false), confirmDelete = ref(false)
const message = ref('')
const results: Record<LoginResult, string> = {
  filled: '已填入，请在网页上确认登录。',
  username: '已填入账号。进入密码页后，再点一次填入。',
  removed: '已从本机删除。网站当前的登录状态不变。',
  unavailable: '无法处理，请核对站点和 Windows 加密状态。',
  noForm: '未找到可安全填入的登录表单。请打开本站登录页，确保输入框可见。'
}
function close() { window.browser.send({ action: 'login', id: props.id }) }
async function run(request: LoginAction) {
  if (busy.value) return
  busy.value = true
  password.value = ''
  confirmDelete.value = false
  const result = await window.browser.siteLogin(props.id, props.site.origin, request).catch(() => 'unavailable' as const)
  busy.value = false
  message.value = (request.action === 'save' && result !== 'unavailable' ? '已加密保存。' : '') + results[result]
  if (result !== 'unavailable') {
    username.value = ''
    editing.value = result === 'removed'
  }
}
</script>

<template>
  <aside aria-label="网站账号" @keydown.esc="close">
    <div class="heading"><Icon name="key" /><strong>网站账号</strong><button aria-label="关闭账号面板" @click="close"><Icon name="close" /></button></div>
    <div class="origin">{{ site.origin }}</div>
    <p>网站允许的登录状态会自动保留。登录过期后，可在这里填入账号和密码。</p>
    <p v-if="!site.available" role="alert">Windows 加密服务不可用，无法保存或填入。</p>
    <form v-if="site.available && editing" autocomplete="off" @submit.prevent="run({action:'save',username,password})">
      <label>账号<input v-model="username" autocomplete="off" spellcheck="false" maxlength="320" required /></label>
      <label>密码<input v-model="password" type="password" autocomplete="new-password" maxlength="4096" required /></label>
      <button class="primary" type="submit" :disabled="busy || !username.trim() || !password">{{ site.saved ? '替换并填入' : '保存并填入' }}</button>
      <button v-if="site.saved" type="button" @click="editing=false; password=''; username=''">取消修改</button>
    </form>
    <template v-else-if="site.saved">
      <button v-if="site.available" class="primary" :disabled="busy" @click="run({ action:'fill' })">填入登录页</button>
      <button v-if="site.available && !confirmDelete" :disabled="busy" @click="editing=true; message=''">更换账号或密码</button>
      <button v-if="!confirmDelete" class="remove" :disabled="busy" @click="confirmDelete=true">删除保存的账号</button>
      <div v-else class="confirm"><button @click="confirmDelete=false">取消</button><button class="remove" @click="run({action:'remove'})">确认删除</button></div>
    </template>
    <p role="status" class="result">{{ message }}</p>
    <p class="foot">每个站点保存一组账号，由当前 Windows 用户加密保护。只在你点击后填入上方站点，网页可以读取填入的内容。请核对域名。验证码仍需自行完成。</p>
  </aside>
</template>

<style scoped>
aside { position:absolute; inset:88px 0 0 auto; width:min(356px,38vw); padding:18px; background:var(--ink); overflow:auto; border-left:1px solid var(--line); font-size:13px }
.heading,.confirm { display:flex; align-items:center; gap:10px; font-size:16px }
.heading button { margin-left:auto }
.origin { overflow-wrap:anywhere; margin:18px 0 8px; user-select:text; font-weight:600 }
.key,.result { color:var(--ice) }
p { color:var(--muted); line-height:1.7; margin-bottom:16px }
form { display:block; border:none }
label { display:block; margin:14px 0 }
input { display:block; width:100%; height:36px; margin-top:6px; padding:0 10px; border:1px solid var(--line); border-radius:7px; background:var(--panel); user-select:text }
input:focus-visible { border-color:var(--ice) }
button { width:100%; margin-bottom:6px }
.heading button { width:32px; margin-bottom:0 }
.primary,.primary:enabled:hover { height:38px; color:var(--ink); background:var(--ice); font-weight:600 }
.primary:focus-visible { outline-color:var(--ink); outline-offset:-4px }
.remove,[role=alert] { color:#ffb3a3 }
.foot { border-top:1px solid var(--line); padding-top:14px; font-size:12px }
</style>
