import { afterEach, describe, expect, it, vi } from 'vitest'
import { request } from 'node:http'
import { McpAskChannel, MCP_ASK_TOKEN, MCP_ASK_URL, type McpAskHandler } from './mcpAsk'

/** POSTs to the channel as an MCP server would; `abortAfter` drops the connection instead of waiting. */
function post(url: string, token: string, body: unknown, path = '/ask', abortAfter?: number): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const req = request(`${url}${path}`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }))
    })
    req.on('error', reject)
    req.end(typeof body === 'string' ? body : JSON.stringify(body))
    if (abortAfter !== undefined) setTimeout(() => { req.destroy(); resolve({ status: 0, body: null }) }, abortAfter)
  })
}

const vars = (channel: McpAskChannel, sessionId: string): { url: string; token: string } => {
  const env = Object.fromEntries(channel.env(sessionId).map((v) => [v.name, v.value]))
  return { url: env[MCP_ASK_URL], token: env[MCP_ASK_TOKEN] }
}

describe('McpAskChannel', () => {
  let channel: McpAskChannel | undefined
  afterEach(async () => { await channel?.stop() })

  it('gives no variables before it starts, then a local URL and a stable token per session', async () => {
    channel = new McpAskChannel(async () => ({ action: 'decline' }))
    expect(channel.env('s1')).toEqual([])
    await channel.start()
    const a = vars(channel, 's1')
    expect(a.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    expect(a.token).toMatch(/^[0-9a-f]{64}$/)
    expect(vars(channel, 's1')).toEqual(a)
    expect(vars(channel, 's2').token).not.toBe(a.token)
  })

  it("routes a request to its token's session and returns the answer", async () => {
    const handle = vi.fn<McpAskHandler>(async (sessionId) => ({ action: 'accept', content: { who: sessionId } }))
    channel = new McpAskChannel(handle)
    await channel.start()
    vars(channel, 's1')
    const { url, token } = vars(channel, 's2')
    const ask = { message: 'Allow?', requestedSchema: { type: 'object', properties: {} }, confirmation: { field: 'f', allow: 'yes' } }
    expect(await post(url, token, ask)).toEqual({ status: 200, body: { action: 'accept', content: { who: 's2' } } })
    expect(handle).toHaveBeenCalledWith('s2', ask, expect.any(AbortSignal))
  })

  it('refuses an unknown token, another path and a malformed request', async () => {
    const handle = vi.fn<McpAskHandler>(async () => ({ action: 'decline' }))
    channel = new McpAskChannel(handle)
    await channel.start()
    const { url, token } = vars(channel, 's1')
    expect((await post(url, 'nope', { message: 'x', requestedSchema: {} })).status).toBe(401)
    expect((await post(url, token, { message: 'x', requestedSchema: {} }, '/other')).status).toBe(404)
    expect((await post(url, token, 'not json')).status).toBe(400)
    expect((await post(url, token, { requestedSchema: {} })).status).toBe(400)
    expect((await post(url, token, { message: 'x', requestedSchema: {}, confirmation: { field: 1 } })).status).toBe(400)
    expect(handle).not.toHaveBeenCalled()
  })

  it('aborts the question when the server drops the connection', async () => {
    let signal: AbortSignal | undefined
    channel = new McpAskChannel((_id, _ask, s) => { signal = s; return new Promise((resolve) => s.addEventListener('abort', () => resolve({ action: 'cancel' }))) })
    await channel.start()
    const { url, token } = vars(channel, 's1')
    await post(url, token, { message: 'x', requestedSchema: {} }, '/ask', 100)
    await vi.waitFor(() => expect(signal?.aborted).toBe(true))
  })
})
