import { dialog, protocol, session, type BrowserWindow } from 'electron'
import { randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { basename, extname } from 'node:path'
import { Readable } from 'node:stream'

protocol.registerSchemesAsPrivileged([{ scheme: 'hc-video', privileges: { standard: true, secure: true, stream: true } }])

export type LocalFile = { url: string; path: string; title: string; size: number; modified: number }
const files = new Map<string, LocalFile>()
export const localPartition = 'local-video'

export async function chooseFile(window: BrowserWindow) {
  const { filePaths } = await dialog.showOpenDialog(window, {
    title: '打开本地视频', properties: ['openFile'], filters: [{ name: 'MP4 视频', extensions: ['mp4'] }]
  })
  const path = filePaths[0]
  if (!path) return
  return localFile(path)
}

export async function localFile(path: string) {
  if (extname(path).toLowerCase() !== '.mp4' || path.startsWith('\\\\')) throw Error('Expected a local MP4')
  const info = await stat(path)
  if (!info.isFile() || !info.size) throw Error('Empty video')
  const url = `hc-video://${randomUUID()}/`
  const file = { url, path, title: basename(path), size: info.size, modified: info.mtimeMs }
  files.set(url, file)
  return file
}

export function forgetFile(file: LocalFile) { files.delete(file.url) }

export function registerLocalPlayer() {
  const local = session.fromPartition(localPartition)
  local.setPermissionRequestHandler((_wc, permission, allow) => allow(permission === 'fullscreen'))
  local.setPermissionCheckHandler((_wc, permission) => permission === 'fullscreen')
  local.on('will-download', event => event.preventDefault())
  local.protocol.handle('hc-video', async request => {
    const file = files.get(new URL('/', request.url).href)
    if (!file || !['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 404 })
    if (request.url === file.url) {
      return new Response(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>本地视频</title>
        <style>body{margin:0;background:#090e15}video{display:block;width:100vw;height:100vh;object-fit:contain}</style>
        <video controls playsinline preload="metadata" src="video.mp4"></video></html>`, { headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "default-src 'none'; media-src 'self' blob:; style-src 'unsafe-inline'; base-uri 'none'"
      } })
    }
    if (request.url !== file.url + 'video.mp4') return new Response(null, { status: 404 })
    const range = request.headers.get('range')
    const match = range?.match(/^bytes=(\d+)-(\d*)$/)
    const start = match ? Number(match[1]) : 0
    const end = match?.[2] ? Math.min(file.size - 1, Number(match[2])) : file.size - 1
    if ((range && !match) || start > end) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${file.size}` } })
    const headers = new Headers({ 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store', 'Content-Length': String(end - start + 1) })
    if (range) headers.set('Content-Range', `bytes ${start}-${end}/${file.size}`)
    const body = request.method === 'HEAD' ? null : Readable.toWeb(createReadStream(file.path, { start, end, signal: request.signal })) as ReadableStream<Uint8Array>
    return new Response(body, { status: range ? 206 : 200, headers })
  })
}
