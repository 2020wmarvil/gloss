// Opt in with GLOSS_OPENCODE_EXECUTABLE. MCP servers asking through Gloss (SPEC → Questions and
// approvals) with a real agent: OpenCode on local mock inference calls an MCP server that asks a
// confirmation through Gloss's real ask channel, in two sessions at once. The agent isn't involved
// in the question, so this is the same for every agent; Claude, Codex (Full access included) and
// Antigravity were checked by hand on 2026-12-29 with the same server.
import { createServer } from 'node:http'
import { existsSync, mkdtempSync, mkdirSync, readFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { AgentConnection } from './acp'
import { agentEnv } from './agents'
import { OpenCodeSupport } from './opencode'
import { Store } from './db'
import { SessionManager } from './sessions'
import { McpAskChannel } from './mcpAsk'
import type { GlossEvent } from '../shared/ipc'

afterEach(() => vi.unstubAllEnvs())

it.skipIf(!process.env.GLOSS_OPENCODE_EXECUTABLE)("answers a server's confirmation in its own session, with no agent in between", async () => {
  const executable = process.env.GLOSS_OPENCODE_EXECUTABLE!
  const dir = mkdtempSync(join(tmpdir(), 'gloss-mcp-ask-'))
  const cwd = join(dir, 'project')
  mkdirSync(cwd)
  // The model calls the server's tool once, then repeats its result.
  const model = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    if (!req.url?.endsWith('/chat/completions')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ data: [] }))
      return
    }
    const payload = JSON.parse(body) as { messages: { role: string; content?: unknown }[]; tools?: { function: { name: string } }[] }
    const chunk = (delta: object, finish: string | null = null): string => `data: ${JSON.stringify({
      id: 'chatcmpl-test', object: 'chat.completion.chunk', created: 1, model: 'probe',
      choices: [{ index: 0, delta, finish_reason: finish }]
    })}\n\n`
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const last = payload.messages.at(-1)
    // OpenCode v2 lists MCP tools in its Code Mode catalog, called through its execute tool.
    const path = /tools\.[^\s(]*confirm_write[^\s(]*/.exec(JSON.stringify(payload.messages).replace(/\\"/g, '"'))?.[0]
    if (last?.role === 'user' && path && payload.tools?.some((t) => t.function.name === 'execute')) {
      const call = { name: 'execute', arguments: JSON.stringify({ code: `return await ${path}({})` }) }
      res.write(chunk({ role: 'assistant', tool_calls: [{ index: 0, id: 'call-confirm', type: 'function', function: call }] }))
      res.end(chunk({}, 'tool_calls') + 'data: [DONE]\n\n')
      return
    }
    res.write(chunk({ role: 'assistant', content: `Tool said: ${JSON.stringify(last?.content)}` }))
    res.end(chunk({}, 'stop') + 'data: [DONE]\n\n')
  })
  await new Promise<void>((done) => model.listen(0, '127.0.0.1', done))
  const port = (model.address() as { port: number }).port
  vi.stubEnv('OPENCODE_CONFIG_CONTENT', JSON.stringify({
    model: 'gloss-test/probe', update: 'disable', snapshots: false,
    agents: { title: { disabled: true } },
    policies: [
      { action: 'provider.use', resource: '*', effect: 'deny' },
      { action: 'provider.use', resource: 'gloss-test', effect: 'allow' }
    ],
    providers: {
      'gloss-test': {
        package: '@opencode/ai/providers/openai-compatible',
        settings: { baseURL: `http://127.0.0.1:${port}/v1`, apiKey: 'local-test' },
        models: { probe: { name: 'Local probe', limit: { context: 65536, output: 1024 } } }
      }
    }
  }))
  const config = new OpenCodeSupport(join(dir, 'gloss')).config(executable)
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(path|systemroot|windir|comspec|pathext|temp|tmp|systemdrive)$/i.test(key))),
    HOME: dir, USERPROFILE: dir, APPDATA: join(dir, 'roaming'), LOCALAPPDATA: join(dir, 'local'),
    XDG_CONFIG_HOME: join(dir, 'config'), XDG_DATA_HOME: join(dir, 'data'),
    XDG_CACHE_HOME: join(dir, 'cache'), XDG_STATE_HOME: join(dir, 'state'),
    OPENCODE_DISABLE_MODELS_FETCH: 'true',
    OPENCODE_CONFIG_CONTENT: process.env.OPENCODE_CONFIG_CONTENT
  }
  const ready = join(dir, 'ready.txt')
  const events: GlossEvent[] = []
  const store = new Store(join(dir, 'gloss.db'))
  let manager: SessionManager | undefined = undefined
  const channel = new McpAskChannel((sessionId, ask, signal) => manager!.askFromServer(sessionId, ask, signal))
  await channel.start()
  manager = new SessionManager({
    store, emit: (e) => events.push(e), getAgentConfig: () => config,
    agentEnv: (c) => agentEnv(c, env), connect: (c, e, h) => AgentConnection.start(c, e, h),
    runInTerminal: async () => { throw new Error('No interactive login in this test') },
    mcpServers: () => [{ name: 'askprobe', command: process.execPath, args: [resolve('src/main/fixtures/ask-mcp-server.mjs')], env: [{ name: 'ASK_PROBE_READY', value: ready }] }],
    mcpAskEnv: (sessionId) => channel.env(sessionId),
    permissionMode: () => 'bypass'
  })
  try {
    const [a, b] = [await manager.createSession(cwd, 'opencode'), await manager.createSession(cwd, 'opencode')]
    for (const session of [a, b]) {
      expect(manager.openSession(session.id).live.autoApprove).toBe(true)
      // OpenCode connects MCP servers in the background: wait until this session's server listed its
      // tool, then ask until its catalog has it (a moment later); the model calls it when it does.
      const token = channel.env(session.id).find((v) => v.name === 'GLOSS_MCP_TOKEN')!.value
      await vi.waitFor(() => expect(existsSync(ready) && readFileSync(ready, 'utf8')).toContain(token), { timeout: 30000 })
      const reply = (): string => store.listMessages(session.id).filter((m) => m.role === 'agent').map((m) => m.text).join('')
      for (let turn = 0; turn < 10 && !reply().includes('approval_choice'); turn++) {
        expect(await manager.send(session.id, 'confirm it', null)).toMatchObject({ stopReason: 'end_turn' })
      }
      expect(reply().replaceAll('\\', '')).toContain('"action":"accept","content":{"approval_choice":"ALLOW_ONCE"}')
    }
    // Each server asked in its own session.
    const notices = events.filter((e) => e.type === 'notice')
    expect(notices).toEqual([a, b].map((s) => ({ type: 'notice', sessionId: s.id, threadId: null, text: 'Auto-approved: Allow confirm_write?' })))
  } finally {
    await manager.dispose()
    await channel.stop()
    store.close()
    model.closeAllConnections()
    await new Promise<void>((done) => model.close(() => done()))
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
}, 120000)
