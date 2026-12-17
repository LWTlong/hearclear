import { ipcRenderer } from 'electron'

function visible(input: HTMLInputElement) {
  const rect = input.getBoundingClientRect()
  return input.isConnected && !input.readOnly && !input.matches(':disabled') && !input.closest('[inert],[aria-hidden="true"]') &&
    input.checkVisibility({ opacityProperty: true, visibilityProperty: true }) && rect.width > 8 && rect.height > 8 &&
    rect.bottom > 0 && rect.right > 0 && rect.left < innerWidth && rect.top < innerHeight
}

function loginFields(origin: string, username: string) {
  if (window !== window.top || location.protocol !== 'https:' || location.origin !== origin || document.hidden) return false
  const inputs = Array.from(document.querySelectorAll('input')).filter(visible)
  const passwords = inputs.filter(i => i.type === 'password')
  const secret = passwords[0]
  if (passwords.length > 1 || secret?.autocomplete.includes('new-password') || secret?.autocomplete.includes('one-time-code')) return false
  const users = inputs.filter(i => ['text','email','tel'].includes(i.type) && (!secret || i.form === secret.form) &&
    (i.autocomplete.includes('username') || i.type === 'email' || (secret && /user|email|login|account|phone/i.test(i.name + ' ' + i.id))))
  const user = users[0]
  if (users.length > 1 || (!secret && !user?.autocomplete.includes('username'))) return false
  const form = (secret ?? user).form
  if (form && (new URL(form.action || location.href, location.href).origin !== origin ||
    (secret && form.method !== 'post'))) return false
  if (secret && (!form || !user) && secret.autocomplete !== 'current-password') return false
  if (secret && form && Array.from(form.elements).some(el => el.matches('[formaction],[formmethod]'))) return false
  if (user?.value && user.value !== username) return false
  return { user, secret, form }
}

function fill(origin: string, username: string, password: string) {
  const fields = loginFields(origin, username)
  if (!fields) return false
  const { user, secret, form } = fields
  function set(input: HTMLInputElement, value: string) {
    input.value = value
    input.dispatchEvent(new Event('input', { bubbles: true }))
    input.dispatchEvent(new Event('change', { bubbles: true }))
  }
  if (user) {
    set(user, username)
    if (!secret) return 'username'
    // Input handlers may replace the login form or change its submission method.
    const current = loginFields(origin, username)
    if (!current || current.user !== user || current.secret !== secret || current.form !== form || user.value !== username) return false
  }
  set(secret, password)
  return 'filled'
}

ipcRenderer.on('guest:fill-login', (event, { origin, username, password }) => {
  const port = event.ports[0]
  if (!port) return
  try { port.postMessage(fill(origin, username, password)) }
  catch { port.postMessage(false) }
  finally { port.close() }
})
