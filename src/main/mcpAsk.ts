import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import type { AddressInfo } from 'node:net'

/**
 * What an MCP server asks the user through Gloss (SPEC → Questions and approvals → MCP servers
 * asking through Gloss): an MCP form elicitation, optionally marked as a confirmation Gloss may
 * answer itself when the session auto-approves.
 */
export type McpAsk = {
  message: string
  requestedSchema: unknown
  /** The form's field and the value that allows this one call. */
  confirmation?: { field: string; allow: string }
}

/** The answer, as an MCP elicitation result. */
export type McpAskAnswer = { action: 'accept'; content: Record<string, unknown> } | { action: 'decline' | 'cancel' }

export type McpAskHandler = (sessionId: string, ask: McpAsk, signal: AbortSignal) => Promise<McpAskAnswer>

/** Names of the environment variables a session's stdio MCP servers get. */
export const MCP_ASK_URL = 'GLOSS_MCP_URL'
export const MCP_ASK_TOKEN = 'GLOSS_MCP_TOKEN'

const MAX_BODY = 256 * 1024

/**
 * A local HTTP endpoint (127.0.0.1, random port) through which a session's MCP servers ask the
 * user, without going through the agent. Each session has its own token, so a server can only
 * ask in the session it was started for. POST `<url>/ask` with `Authorization: Bearer <token>`
 * and an `McpAsk` body; the response is held until the user answers.
 */
export class McpAskChannel {
  private server: Server | undefined
  private port = 0
  private readonly tokens = new Map<string, string>()
  private readonly sessions = new Map<string, string>()

  constructor(private readonly handle: McpAskHandler) {}

  async start(): Promise<void> {
    if (this.server) return
    const server = createServer((req, res) => void this.request(req, res).catch(() => {
      if (!res.headersSent) reply(res, 500, { error: 'internal error' })
    }))
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve() })
    })
    // Answers wait on the user, for as long as it takes.
    server.requestTimeout = 0
    server.headersTimeout = 60_000
    this.server = server
    this.port = (server.address() as AddressInfo).port
  }

  async stop(): Promise<void> {
    const server = this.server
    this.server = undefined
    if (!server) return
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }

  get url(): string | null {
    return this.server ? `http://127.0.0.1:${this.port}` : null
  }

  /** The variables for the session's stdio MCP servers; none before start. */
  env(sessionId: string): { name: string; value: string }[] {
    const url = this.url
    if (!url) return []
    let token = this.tokens.get(sessionId)
    if (!token) {
      token = randomBytes(32).toString('hex')
      this.tokens.set(sessionId, token)
      this.sessions.set(token, sessionId)
    }
    return [{ name: MCP_ASK_URL, value: url }, { name: MCP_ASK_TOKEN, value: token }]
  }

  private sessionOf(req: IncomingMessage): string | undefined {
    const auth = req.headers.authorization ?? ''
    const given = Buffer.from(auth.startsWith('Bearer ') ? auth.slice(7) : '')
    for (const [token, sessionId] of this.sessions) {
      const expected = Buffer.from(token)
      if (given.length === expected.length && timingSafeEqual(given, expected)) return sessionId
    }
    return undefined
  }

  private async request(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== 'POST' || req.url !== '/ask') return reply(res, 404, { error: 'not found' })
    const sessionId = this.sessionOf(req)
    if (!sessionId) return reply(res, 401, { error: 'unknown token' })
    let ask: McpAsk
    try {
      ask = parseAsk(await body(req))
    } catch (err) {
      return reply(res, 400, { error: err instanceof Error ? err.message : 'bad request' })
    }
    // The server gave up (its tool call was cancelled, or it exited): withdraw the question.
    const abort = new AbortController()
    res.once('close', () => { if (!res.writableFinished) abort.abort() })
    const answer = await this.handle(sessionId, ask, abort.signal)
    if (!abort.signal.aborted) reply(res, 200, answer)
  }
}

function reply(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(value))
}

async function body(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > MAX_BODY) throw new Error('request too large')
    chunks.push(chunk as Buffer)
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { throw new Error('invalid JSON') }
}

function parseAsk(value: unknown): McpAsk {
  if (typeof value !== 'object' || value === null) throw new Error('expected an object')
  const v = value as Record<string, unknown>
  if (typeof v.message !== 'string') throw new Error('message is required')
  if (typeof v.requestedSchema !== 'object' || v.requestedSchema === null) throw new Error('requestedSchema is required')
  const c = v.confirmation as Record<string, unknown> | undefined
  if (c !== undefined && (typeof c !== 'object' || c === null || typeof c.field !== 'string' || typeof c.allow !== 'string')) {
    throw new Error('confirmation must be {field, allow} strings')
  }
  return {
    message: v.message,
    requestedSchema: v.requestedSchema,
    ...(c ? { confirmation: { field: c.field as string, allow: c.allow as string } } : {})
  }
}
