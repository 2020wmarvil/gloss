import { createServer, type Server } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { isPrivateAddress, readRemoteImage, remoteImageUrl } from './remoteImage'
import { readMarkdownImage } from './markdownImage'

let server: Server | undefined
afterEach(() => { server?.close(); server = undefined })

describe('Remote markdown images', () => {
  it('accepts only http and https URLs', () => {
    expect(remoteImageUrl('https://example.com/a.png')?.hostname).toBe('example.com')
    expect(remoteImageUrl('http://example.com/a.png')).not.toBeNull()
    for (const src of ['file:///C:/a.png', 'data:image/png;base64,x', 'javascript:alert(1)', 'a.png', 'C:/a.png']) expect(remoteImageUrl(src)).toBeNull()
  })

  it('treats loopback, private and link-local addresses as private', () => {
    for (const a of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', '::', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1']) expect(isPrivateAddress(a)).toBe(true)
    for (const a of ['8.8.8.8', '172.32.0.1', '100.128.0.1', '2606:4700::1111']) expect(isPrivateAddress(a)).toBe(false)
  })

  it('never fetches from this computer or the local network', async () => {
    let hits = 0
    server = createServer((_req, res) => { hits++; res.end() })
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as { port: number }).port
    await expect(readRemoteImage(new URL(`http://127.0.0.1:${port}/a.png`))).rejects.toThrow('local or private')
    await expect(readRemoteImage(new URL(`http://localhost:${port}/b.png`))).rejects.toThrow('local or private')
    await expect(readMarkdownImage(`http://[::1]:${port}/c.png`, undefined, true)).rejects.toThrow('local or private')
    expect(hits).toBe(0)
  })
})
