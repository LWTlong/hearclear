import { contextBridge, ipcRenderer } from 'electron'
import type { BrowserBridge } from '../shared/browser'

const bridge: BrowserBridge = {
  siteLogin: (id, origin, request) => ipcRenderer.invoke('browser:site-login', id, origin, request),
  diagnostic: id => ipcRenderer.invoke('browser:diagnostic', id),
  saveOriginal: id => ipcRenderer.invoke('export:original', id),
  exportLocal: (id, options) => ipcRenderer.invoke('export:local', id, options),
  cancelExport: () => ipcRenderer.send('export:cancel'),
  planStory: brief => ipcRenderer.invoke('generation:story', brief),
  rememberPhoto: (id, keep) => ipcRenderer.invoke('generation:remember', id, keep),
  pickAsset: kind => ipcRenderer.invoke('generation:asset', kind),
  generatedPreview: id => ipcRenderer.invoke('generation:preview', id),
  saveGenerated: id => ipcRenderer.invoke('generation:save', id),
  webCache: clear => ipcRenderer.invoke('settings:webCache', clear),
  chooseModel: name => ipcRenderer.invoke('settings:chooseModel', name),
  settings: () => ipcRenderer.invoke('settings:get'),
  save: (preferences, key) => ipcRenderer.invoke('settings:save', preferences, key),
  importRules: () => ipcRenderer.invoke('settings:import'),
  exportRules: rules => ipcRenderer.invoke('settings:export', rules),
  testService: () => ipcRenderer.invoke('settings:test'),
  send: command => ipcRenderer.send('browser:command', command),
  subscribe(callback) {
    ipcRenderer.on('browser:state', (_event, state) => callback(state))
    ipcRenderer.send('browser:ready')
  },
  clipPosition: id => ipcRenderer.invoke('browser:clip-position', id),
  focusAddress(callback) {
    ipcRenderer.on('browser:focus-address', () => callback())
  }
}
contextBridge.exposeInMainWorld('browser', bridge)
