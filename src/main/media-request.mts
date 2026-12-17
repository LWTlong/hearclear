import { publicMediaQuery } from '../shared/media.mts'
import { lookup } from 'node:dns/promises'
import { get as secureGet } from 'node:https'
import { get, type IncomingMessage } from 'node:http'
import { BlockList, isIPv4 } from 'node:net'

const excluded = new BlockList()
for (const range of ['0.0.0.0/8','10.0.0.0/8','100.64.0.0/10','127.0.0.0/8','169.254.0.0/16','172.16.0.0/12',
  '192.0.0.0/24','192.0.2.0/24','192.168.0.0/16','198.18.0.0/15','198.51.100.0/24','203.0.113.0/24','224.0.0.0/3']) {
  const [base, bits] = range.split('/')
  excluded.addSubnet(base, Number(bits))
}

let testOrigin: string | undefined
export function setMediaTestOrigin(origin?: string) {
  testOrigin = origin && /^http:\/\/127\.0\.0\.1:\d+$/.test(origin) && URL.parse(origin)?.origin === origin ? origin : undefined
}

export function allowedMediaOrigin(origin: string) {
  return origin === testOrigin || URL.parse(origin)?.protocol === 'https:'
}

// Only the URL already observed and approved on the current page (or its validated sibling segment) reaches here.
export async function mediaRequest(href: string, signal: AbortSignal, range?: string) {
  const url = new URL(href)
  const loopback = url.origin === testOrigin
  if (url.username || url.password || !publicMediaQuery(url) || url.hash || !allowedMediaOrigin(url.origin)) throw Error('Invalid media address')
  const { address } = await lookup(url.hostname, { family: 4 })
  if (!loopback && /^198\.1[89]\./.test(address) && !isIPv4(url.hostname)) throw Error('Reserved media address')
  if (!loopback && (!isIPv4(address) || excluded.check(address))) throw Error('Private media address')
  signal.throwIfAborted()
  return new Promise<IncomingMessage>((resolve, reject) => {
    const request = loopback ? get : secureGet
    // Pin the checked address for this connection while retaining the original TLS hostname. Never follow redirects.
    request(url, { signal, family: 4, lookup: (_host, _options, done) => done(null, address, 4),
      headers: { 'Accept-Encoding': 'identity', ...(range && { Range: range }) } }, resolve).once('error', reject)
  })
}
