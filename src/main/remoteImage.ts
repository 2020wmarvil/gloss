// Remote markdown images, fetched by the main process only when the user turns on
// Settings > General > Show web images (SPEC → Security, Markdown images). The renderer's CSP stays
// `img-src 'self' data:`: it gets the same data: URL a local image gives.
import { lookup as dnsLookup, type LookupAddress } from 'node:dns'
import { request as httpRequest, type IncomingMessage } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { isIP, type LookupFunction } from 'node:net'
import { imageMime } from './markdownImage'

const MAX_BYTES = 20 * 1024 * 1024
const MAX_REDIRECTS = 5
const TIMEOUT_MS = 15_000
const CACHE_ENTRIES = 32

/** An http(s) URL, or null. */
export function remoteImageUrl(src: string): URL | null {
  try {
    const url = new URL(src)
    return url.protocol === 'https:' || url.protocol === 'http:' ? url : null
  } catch { return null }
}

/** Loopback, private, link-local, CGNAT, multicast and unspecified addresses: never fetched, so a message can't make Gloss call local services. */
export function isPrivateAddress(address: string): boolean {
  const v4 = address.match(/^(?:::ffff:)?(\d+)\.(\d+)\.(\d+)\.(\d+)$/i)
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])]
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 198 && (b === 18 || b === 19))
  }
  const v6 = address.toLowerCase()
  return v6 === '::' || v6 === '::1' || /^f[cd]/.test(v6) || /^fe[89ab]/.test(v6) || v6.startsWith('ff') || v6.startsWith('::ffff:')
}

/** Resolves as usual but refuses private addresses, checked at connect time so DNS can't swap them in later. */
const publicLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, { ...options, all: true }, (error, addresses: LookupAddress[]) => {
    if (error) return callback(error, '', 0)
    const allowed = addresses.filter((a) => !isPrivateAddress(a.address))
    if (!allowed.length) return callback(new Error('Remote images on local or private networks are not loaded.'), '', 0)
    if (options.all) return (callback as unknown as (e: null, a: LookupAddress[]) => void)(null, allowed)
    callback(null, allowed[0].address, allowed[0].family)
  })
}

function get(url: URL): Promise<IncomingMessage> {
  if (isIP(url.hostname.replace(/^\[|\]$/g, '')) && isPrivateAddress(url.hostname.replace(/^\[|\]$/g, ''))) {
    return Promise.reject(new Error('Remote images on local or private networks are not loaded.'))
  }
  return new Promise((resolve, reject) => {
    const request = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, {
      method: 'GET',
      lookup: publicLookup,
      headers: { accept: 'image/png,image/jpeg,image/gif,image/webp', 'user-agent': 'Gloss' },
      timeout: TIMEOUT_MS
    }, resolve)
    request.on('timeout', () => request.destroy(new Error('The image took too long to load.')))
    request.on('error', reject)
    request.end()
  })
}

async function download(start: URL): Promise<string> {
  let url = start
  for (let hop = 0; ; hop++) {
    const response = await get(url)
    const status = response.statusCode ?? 0
    if (status >= 300 && status < 400 && response.headers.location) {
      response.resume()
      if (hop >= MAX_REDIRECTS) throw new Error('The image redirects too many times.')
      const next = remoteImageUrl(new URL(response.headers.location, url).href)
      if (!next) throw new Error('The image redirects to a link that is not http or https.')
      url = next
      continue
    }
    if (status !== 200) { response.resume(); throw new Error(`The server answered ${status}.`) }
    if (Number(response.headers['content-length']) > MAX_BYTES) { response.destroy(); throw new Error('Image exceeds the 20 MB limit.') }
    const chunks: Buffer[] = []
    let length = 0
    for await (const chunk of response as AsyncIterable<Buffer>) {
      length += chunk.length
      if (length > MAX_BYTES) { response.destroy(); throw new Error('Image exceeds the 20 MB limit.') }
      chunks.push(chunk)
    }
    const data = Buffer.concat(chunks)
    const mime = imageMime(data)
    if (!mime) throw new Error('Supported image formats: PNG, JPEG, GIF, and WebP.')
    return `data:${mime};base64,${data.toString('base64')}`
  }
}

/** Recent results by URL (failures too, so a broken link isn't retried on every render), and loads in flight. */
const cache = new Map<string, Promise<string>>()

export function readRemoteImage(url: URL): Promise<string> {
  const key = url.href
  const hit = cache.get(key)
  if (hit) {
    cache.delete(key)
    cache.set(key, hit)
    return hit
  }
  const result = download(url)
  cache.set(key, result)
  // A failure is kept a minute, then retried: the network may be back.
  result.catch(() => setTimeout(() => { if (cache.get(key) === result) cache.delete(key) }, 60_000).unref())
  if (cache.size > CACHE_ENTRIES) cache.delete(cache.keys().next().value!)
  return result
}
