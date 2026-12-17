import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron as electron } from 'playwright-core'
import executablePath from 'electron'

const profile = await mkdtemp(join(tmpdir(),'hc-login-'))
const site = 'https://login.example.test'
const username = randomUUID(), secret = randomUUID()
let app
async function open() {
  const packaged = process.env.HEARCLEAR_EXE
  app = await electron.launch({executablePath:packaged || executablePath,args:[`--user-data-dir=${profile}`, ...(packaged ? [] : ['.'])]})
  const shell = await app.firstWindow()
  shell.setDefaultTimeout(8000)
  // The isolated test partition serves the entire mock site locally. No network or real accounts.
  await app.evaluate(({ session }) => {
    session.fromPartition('persist:hearclear-web').protocol.handle('https', () => new Response(`<!doctype html><html><meta charset="utf-8"><title>Account test</title>
      <form method="post"><input name="account" autocomplete="username"><input type="password" autocomplete="current-password"></form>
      <script>window.submitted=false; document.forms[0].onsubmit=e=>{window.submitted=true;e.preventDefault()}</script></html>`,{headers:{'Content-Type':'text/html'}}))
  })
  const button = name => shell.getByRole('button',{name,exact:true})
  const guest = script => app.evaluate(({BrowserWindow},script)=>BrowserWindow.getAllWindows()[0].contentView.children.find(v=>v.getVisible()).webContents.executeJavaScript(script),script)
  await button('网页浏览').click()
  const visit = async url => {
    const field = shell.getByLabel('地址栏',{exact:true})
    await field.fill(url)
    await field.press('Enter')
    await shell.waitForFunction(url=>document.querySelector('.selected button')?.title === 'Account test' && document.querySelector('.address:not(.loading) input')?.value === url,url)
  }
  await visit(site+'/login')
  return {shell,button,guest,visit}
}
try {
  const first = await open()
  await first.guest(`localStorage.setItem('profile','remembered');document.cookie='sessionTest=ok; Max-Age=3600; Secure; SameSite=Strict'`)
  assert.equal(await first.guest('typeof window.browser'),'undefined')
  await first.button('网站账号').click()
  await first.shell.getByLabel('账号',{exact:true}).fill(username)
  await first.shell.getByLabel('密码',{exact:true}).fill(secret)
  await first.button('保存并填入').click()
  await first.shell.getByText(/已加密保存。已填入/).waitFor()
  const correct = `document.forms[0].elements[0].value === ${JSON.stringify(username)} && document.forms[0].elements[1].value === ${JSON.stringify(secret)} && !window.submitted`
  assert.ok(await first.guest(correct))
  await mkdir('artifacts/evidence',{recursive:true})
  await first.shell.screenshot({path:'artifacts/evidence/login.png'})
  await app.close()
  app = undefined
  const db = await readFile(join(profile,'preferences.db'))
  for (const value of [username,secret,site]) assert.ok(!db.includes(value))
  const {button,shell,guest,visit} = await open()
  assert.ok(await guest(`document.cookie.includes('sessionTest=ok') && localStorage.getItem('profile')==='remembered'`))
  await guest(`document.cookie='sessionTest=; Max-Age=0; Secure'`)
  assert.ok(await guest(`!document.cookie && !document.querySelector('input[type=password]').value`))
  await button('网站账号').click()
  await button('填入登录页').click()
  await shell.getByText(/已填入，请/).waitFor()
  assert.ok(await guest(correct))
  await visit('https://login.example.test:8443/login')
  await button('网站账号').click()
  await button('保存并填入').waitFor()
  assert.equal(await button('填入登录页').count(),0)
  const result = await shell.evaluate(origin=>window.browser.siteLogin(1,origin,{action:'fill'}),site)
  assert.equal(result,'unavailable')
  await visit(site+'/invalid')
  await guest(`document.forms[0].action='https://other.example.test/login'`)
  await button('网站账号').click()
  await button('填入登录页').click()
  await shell.getByText(/未找到可安全填入/).waitFor()
  assert.ok(await guest(`!document.querySelector('input[type=password]').value && !window.submitted`))
  for (const change of ["s.autocomplete='new-password'", "f.method='get'", "s.hidden=true; u.hidden=true",
    "f.append(s.cloneNode())", "u.oninput=()=>f.method='get'", "u.onchange=()=>s.replaceWith(s.cloneNode())"]) {
    await visit(site+'/form'+randomUUID())
    await guest(`{const f=document.forms[0], [u,s]=f.elements; ${change}; void 0}`)
    await button('网站账号').click()
    await button('填入登录页').click()
    await shell.getByText(/未找到可安全填入/).waitFor()
    assert.ok(await guest(`Array.from(document.querySelectorAll('input[type=password]')).every(s=>!s.value) && !window.submitted`))
  }
  await visit(site+'/steps')
  await guest(`document.querySelector('input[type=password]').hidden=true`)
  await button('网站账号').click()
  await button('填入登录页').click()
  await shell.getByText(/已填入账号/).waitFor()
  assert.ok(await guest(`document.forms[0].elements[0].value === ${JSON.stringify(username)} && !document.forms[0].elements[1].value`))
  await guest(`document.forms[0].elements[0].hidden=true;document.forms[0].elements[1].hidden=false`)
  await button('填入登录页').click()
  await shell.getByText(/已填入，请/).waitFor()
  assert.ok(await guest(correct))
  await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setContentSize(800,500))
  await button('更换账号或密码').click()
  const replacement = randomUUID()
  await shell.getByLabel('账号',{exact:true}).fill(username)
  await shell.getByLabel('密码',{exact:true}).fill(replacement)
  await button('替换并填入').click()
  await shell.getByText(/已加密保存。已填入/).waitFor()
  await app.close()
  app = undefined
  const next = await open()
  await next.button('网站账号').click()
  await next.button('填入登录页').click()
  await next.shell.getByText(/已填入，请/).waitFor()
  assert.ok(await next.guest(correct.replace(secret,replacement)))
  await next.button('删除保存的账号').click()
  await next.button('确认删除').click()
  await next.shell.getByText(/已从本机删除/).waitFor()
  await app.close()
  app = undefined
  const last = await open()
  await last.button('网站账号').click()
  await last.button('保存并填入').waitFor()
  assert.equal(await last.button('填入登录页').count(),0)
  console.log('PASS: restart retained persistent cookies and site storage, expired session filled on click, encrypted record, origin isolation, form checks, no automatic submit, deletion')
} finally {
  await app?.close()
  await rm(profile,{recursive:true,force:true,maxRetries:3})
}
