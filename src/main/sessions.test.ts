import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as acp from '@agentclientprotocol/sdk/unstable'
import type { GlossEvent, PullRequest } from '../shared/ipc'
import { AgentConnection } from './acp'
import type { AgentConfig } from './agents'
import { Store } from './db'
import { folderWhere, ProjectInOtherProfileError, SessionManager, type WorktreeGit } from './sessions'
import type { UnfinishedWork, WorktreeEntry } from './worktrees'
import { FORK_NOTE, FORK_SUMMARY_LABEL, FORK_SUMMARY_PROMPT, splitForkSummary, threadTag, toMainTag, wireTag, withForkSummary } from '../shared/wire'
import { isFirstPass, REVIEW_INSTRUCTIONS, type ReviewDiff } from '../shared/review'
import { perforceRef } from '../shared/perforce'
import { CHAT_INSTRUCTIONS, NO_SECOND_BRAIN } from '../shared/chats'
import { INCOGNITO_NOTICE, ONLY_CHATS_INCOGNITO } from '../shared/incognito'
import type { Session } from '../shared/types'
import { subagentOf } from '../shared/subagents'

type Script = (ctx: {
  sessionId: string
  text: string
  say(text: string, messageId?: string): Promise<void>
  update(update: acp.SessionUpdate): Promise<void>
  requestPermission(title: string, options?: acp.PermissionOption[], signal?: AbortSignal): Promise<acp.RequestPermissionResponse>
  /** Asks the client a question (elicitation/create). A form for this session unless overridden. */
  elicit(params: Record<string, unknown>): Promise<acp.CreateElicitationResponse>
  cancelled: Promise<void>
  /** Resolves with the text of the next message steered into this turn. */
  nextSteer(): Promise<string>
  /** Sends a raw Claude Code message, as the Claude adapter does. Works after the turn too. */
  raw(message: Record<string, unknown>): Promise<void>
  /** Sends an update for another session, a sub-agent's (not saved). */
  updateAs(sessionId: string, update: acp.SessionUpdate): Promise<void>
  /** Asks permission for another session's tool call, a sub-agent's. */
  requestPermissionAs(sessionId: string, title: string): Promise<acp.RequestPermissionResponse>
}) => Promise<acp.StopReason>

/** State shared by every connection to the fake agent, like a real agent's disk state. */
type FakeAgent = {
  beforeNew?(): Promise<void>
  loadSession: boolean
  authMethods: acp.AuthMethod[]
  signedIn: boolean
  sessions: Set<string>
  prompts: string[]
  loads: string[]
  /** The `_meta` of each session/new and session/load, in order. */
  metas: { method: 'new' | 'load'; meta: unknown }[]
  mcpCapabilities: acp.McpCapabilities
  mcpRequests: { method: 'new' | 'load'; servers: acp.McpServer[] }[]
  authenticated: string[]
  connections: number
  /** Session modes reported by session/new and session/load; null = the agent has none. */
  modes: acp.SessionModeState | null
  /** session/set_mode calls, as "sessionId:modeId". */
  modeChanges: string[]
  /** session/set_mode fails. */
  refuseModes: boolean
  /**
   * Each session's saved history, like Claude Code's transcript: prompts, steered
   * messages and what the script sends. session/load replays it.
   */
  transcripts: Map<string, acp.SessionUpdate[]>
  /** History replayed by session/load instead of the transcript, per session. */
  history: Map<string, acp.SessionUpdate[]>
  /** Each session's last change (session/list `updatedAt`), from a clock that ticks on every change. */
  updatedAt: Map<string, string>
  clock: number
  /** Each session's folder, for session/list. */
  cwds: Map<string, string>
  /** session/load fails with an internal error. */
  failLoad: boolean
  /** session/load fails as Codex's does while another Codex client holds the session. */
  loadInUse: boolean
  /** Advertise session/list, session/delete and session/close. */
  canList: boolean
  canDelete: boolean
  canClose: boolean
  closes: string[]
  /** Sessions returned by session/list (filtered by cwd), besides those with a transcript. */
  listed: acp.SessionInfo[]
  /** session/list ignores cwd, as Antigravity's does. */
  listsAll?: boolean
  deleted: string[]
  /** session/delete fails. */
  refuseDelete: boolean
  /** Config options reported by session/new and session/load. */
  configOptions: acp.SessionConfigOption[] | null
  /** session/set_config_option calls, as "sessionId:configId=value". */
  configChanges: string[]
  /** Runs after a config change, like Claude's adapter rebuilding its options on a model switch. */
  afterConfigChange?(configId: string, options: acp.SessionConfigOption[]): acp.SessionConfigOption[]
  promptCapabilities: acp.PromptCapabilities
  /** The full prompt of each session/prompt. */
  promptBlocks: acp.ContentBlock[][]
  /** Slash commands announced after session/new and session/load. */
  commands: acp.AvailableCommand[]
  /** Advertise the Claude adapter's `_session/steering` extension. */
  steering: boolean
  /** The full prompt of each steered message. */
  steers: acp.ContentBlock[][]
  /** Answer every steer with promptRequired, as if the turn had just ended. */
  turnEnding: boolean
  /** What the client advertised in its last initialize. */
  clientCapabilities?: acp.ClientCapabilities
  /** Forks made: session/fork's source and fork point, and Claude's through the Agent SDK. */
  forks: { sessionId: string; messageId: string }[]
  /** session/fork's `_meta`, each time. */
  forkMeta: Record<string, unknown>[]
  script: Script
  /** session/cancel's session ids. */
  cancelled: string[]
  /** What session/load replays, other sessions' updates included, instead of the history. */
  replays: Map<string, acp.SessionNotification[]>
}

function fakeAgent(overrides: Partial<FakeAgent> = {}): FakeAgent {
  return {
    loadSession: true,
    authMethods: [],
    signedIn: true,
    sessions: new Set(),
    prompts: [],
    loads: [],
    metas: [],
    mcpCapabilities: {},
    mcpRequests: [],
    authenticated: [],
    connections: 0,
    modes: null,
    modeChanges: [],
    refuseModes: false,
    transcripts: new Map(),
    history: new Map(),
    updatedAt: new Map(),
    clock: 0,
    cwds: new Map(),
    failLoad: false,
    loadInUse: false,
    canList: false,
    canDelete: false,
    canClose: false,
    closes: [],
    listed: [],
    deleted: [],
    refuseDelete: false,
    configOptions: null,
    configChanges: [],
    promptCapabilities: {},
    promptBlocks: [],
    commands: [],
    steering: false,
    steers: [],
    turnEnding: false,
    forks: [],
    forkMeta: [],
    cancelled: [],
    replays: new Map(),
    script: async ({ say }) => {
      await say('Hello')
      await say(' world')
      return 'end_turn'
    },
    ...overrides
  }
}

/** Records a change to a session's saved history, as the agent would. */
function touch(state: FakeAgent, sessionId: string): void {
  state.clock++
  state.updatedAt.set(sessionId, new Date(Date.UTC(2026, 9, 1) + state.clock * 1000).toISOString())
}

function save(state: FakeAgent, sessionId: string, ...updates: acp.SessionUpdate[]): void {
  state.transcripts.set(sessionId, [...(state.transcripts.get(sessionId) ?? []), ...updates])
  touch(state, sessionId)
}

/** A prompt as the Claude adapter saves it: text, then each file as a link and its context, images as they are. */
function userChunks(prompt: acp.ContentBlock[], messageId: string): acp.SessionUpdate[] {
  return prompt.flatMap((b): acp.SessionUpdate[] => {
    const chunk = (content: acp.ContentBlock): acp.SessionUpdate => ({ sessionUpdate: 'user_message_chunk', content, messageId })
    if (b.type === 'resource' && 'text' in b.resource) {
      const { uri, text } = b.resource
      const name = decodeURIComponent(uri.split('/').pop() ?? uri)
      return [
        chunk({ type: 'text', text: `[@${name}](${uri})` }),
        chunk({ type: 'text', text: `\n<context ref="${uri}">\n${text}\n</context>` })
      ]
    }
    return [chunk(b)]
  })
}

const idOf = (u: acp.SessionUpdate): string | undefined => (u as { messageId?: string | null }).messageId ?? undefined

/** A new saved session with `updates` as its history. Claude gives user messages new ids. */
function forkInto(state: FakeAgent, source: string, updates: acp.SessionUpdate[], newUserIds: boolean): string {
  const id = `fork-${state.forks.length}`
  state.sessions.add(id)
  state.cwds.set(id, state.cwds.get(source) ?? '')
  save(state, id, ...updates.map((u) => (newUserIds && u.sessionUpdate === 'user_message_chunk' ? { ...u, messageId: `f${state.forks.length}-${idOf(u)}` } : u)))
  return id
}

/** The Agent SDK fork Gloss uses for Claude: the history before the user message `uuid`. */
async function forkClaude(state: FakeAgent, sessionId: string, uuid: string): Promise<string | null> {
  state.forks.push({ sessionId, messageId: uuid })
  const transcript = state.transcripts.get(sessionId) ?? []
  const at = transcript.findIndex((u) => u.sessionUpdate === 'user_message_chunk' && idOf(u) === uuid)
  if (at < 0) throw new Error(`Message ${uuid} not found`)
  return at === 0 ? null : forkInto(state, sessionId, transcript.slice(0, at), true)
}

function agentApp(state: FakeAgent): acp.AgentApp {
  state.connections++
  let userMessages = 0
  const cancels = new Map<string, () => void>()
  /** Running turns' steer listeners, by session. */
  const steerTo = new Map<string, (text: string) => void>()
  let next = 0
  return acp
    .agent({ name: 'fake' })
    .onRequest(acp.methods.agent.initialize, (ctx) => {
      state.clientCapabilities = ctx.params.clientCapabilities ?? undefined
      return {
        protocolVersion: acp.PROTOCOL_VERSION,
        agentCapabilities: {
          loadSession: state.loadSession,
          promptCapabilities: state.promptCapabilities,
          mcpCapabilities: state.mcpCapabilities,
          sessionCapabilities: {
            ...(state.canList ? { list: {} } : {}),
            ...(state.canDelete ? { delete: {} } : {}),
            ...(state.canClose ? { close: {} } : {})
          }
        },
        authMethods: state.authMethods,
        ...(state.steering ? { _meta: { steering: { supported: true } } } : {})
      }
    })
    .onRequest('_session/steering', { parse: (p) => p as { sessionId: string; prompt: acp.ContentBlock[] } }, (ctx) => {
      const { sessionId, prompt } = ctx.params
      const deliver = steerTo.get(sessionId)
      if (!deliver || state.turnEnding) return { outcome: 'promptRequired', reason: 'noRunningTurn' }
      state.steers.push(prompt)
      save(state, sessionId, ...userChunks(prompt, `u-${state.connections}-${userMessages++}`))
      deliver(prompt[0]?.type === 'text' ? prompt[0].text : '')
      return { outcome: 'injected' }
    })
    .onRequest(acp.methods.agent.session.list, (ctx) => {
      if (!state.signedIn) throw acp.RequestError.authRequired()
      const saved = [...state.transcripts.keys()]
        .filter((id) => state.sessions.has(id) && !state.listed.some((s) => s.sessionId === id))
        .map((id): acp.SessionInfo => ({ sessionId: id, cwd: state.cwds.get(id) ?? '', updatedAt: state.updatedAt.get(id) }))
      return { sessions: [...state.listed, ...saved].filter((s) => state.listsAll || s.cwd === ctx.params.cwd) }
    })
    .onRequest(acp.methods.agent.session.fork, (ctx) => {
      // Codex's: everything up to the end of the turn of the item named.
      const { sessionId } = ctx.params
      const point = (ctx.params._meta as { jetbrains?: { air?: { fork?: { messageId?: string } } } } | undefined)?.jetbrains?.air?.fork
      const messageId = point?.messageId ?? ''
      state.forks.push({ sessionId, messageId })
      state.forkMeta.push(ctx.params._meta ?? {})
      const transcript = state.transcripts.get(sessionId) ?? []
      // No fork point: the whole session as saved so far, a running turn's part included.
      if (!point) return { sessionId: forkInto(state, sessionId, transcript, false) }
      const at = transcript.findLastIndex((u) => idOf(u) === messageId)
      if (at < 0) throw acp.RequestError.invalidParams({ messageId }, `Fork point message ${messageId} was not found`)
      const prompt = transcript.slice(0, at + 1).findLast((u) => u.sessionUpdate === 'user_message_chunk')
      let end = at + 1
      while (end < transcript.length && !(transcript[end].sessionUpdate === 'user_message_chunk' && idOf(transcript[end]) !== idOf(prompt!))) end++
      return { sessionId: forkInto(state, sessionId, transcript.slice(0, end), false) }
    })
    .onRequest(acp.methods.agent.session.close, (ctx) => {
      state.closes.push(ctx.params.sessionId)
      return {}
    })
    .onRequest(acp.methods.agent.session.delete, (ctx) => {
      if (state.refuseDelete) throw acp.RequestError.internalError()
      state.deleted.push(ctx.params.sessionId)
      state.sessions.delete(ctx.params.sessionId)
      return {}
    })
    .onRequest(acp.methods.agent.session.setConfigOption, (ctx) => {
      const value = 'value' in ctx.params ? String(ctx.params.value) : ''
      state.configChanges.push(`${ctx.params.sessionId}:${ctx.params.configId}=${value}`)
      state.configOptions = (state.configOptions ?? []).map((o) =>
        o.id === ctx.params.configId && o.type === 'select' ? { ...o, currentValue: value } : o
      )
      if (state.afterConfigChange) state.configOptions = state.afterConfigChange(ctx.params.configId, state.configOptions)
      return { configOptions: state.configOptions }
    })
    .onRequest(acp.methods.agent.authenticate, (ctx) => {
      state.authenticated.push(ctx.params.methodId)
      state.signedIn = true
      return {}
    })
    .onRequest(acp.methods.agent.session.new, async (ctx) => {
      await state.beforeNew?.()
      const sessionId = `acp-${state.connections}-${next++}`
      state.metas.push({ method: 'new', meta: ctx.params._meta })
      state.mcpRequests.push({ method: 'new', servers: ctx.params.mcpServers })
      state.sessions.add(sessionId)
      state.cwds.set(sessionId, ctx.params.cwd)
      if (state.commands.length > 0) {
        await ctx.client.notify(acp.methods.client.session.update, {
          sessionId,
          update: { sessionUpdate: 'available_commands_update', availableCommands: state.commands }
        })
      }
      return { sessionId, modes: state.modes, configOptions: state.configOptions }
    })
    .onRequest(acp.methods.agent.session.setMode, (ctx) => {
      if (state.refuseModes) throw acp.RequestError.internalError(undefined, 'mode refused')
      state.modeChanges.push(`${ctx.params.sessionId}:${ctx.params.modeId}`)
      return {}
    })
    .onRequest(acp.methods.agent.session.load, async (ctx) => {
      const { sessionId } = ctx.params
      state.loads.push(sessionId)
      state.metas.push({ method: 'load', meta: ctx.params._meta })
      state.mcpRequests.push({ method: 'load', servers: ctx.params.mcpServers })
      if (state.failLoad) throw acp.RequestError.internalError(undefined, 'transcript unreadable')
      if (state.loadInUse) {
        throw acp.RequestError.invalidRequest(
          { reason: 'thread_active_writer', threadId: sessionId },
          'This Codex session is in use by another Codex client.'
        )
      }
      if (!state.sessions.has(sessionId)) throw acp.RequestError.resourceNotFound(sessionId)
      // Replay history, as the Claude adapter does.
      for (const n of state.replays.get(sessionId) ?? []) await ctx.client.notify(acp.methods.client.session.update, n)
      const history = state.replays.has(sessionId) ? [] : state.history.get(sessionId) ?? state.transcripts.get(sessionId) ?? []
      for (const update of history) {
        await ctx.client.notify(acp.methods.client.session.update, { sessionId, update })
      }
      // Claude Code writes to the transcript when it resumes a session.
      if (state.transcripts.has(sessionId)) touch(state, sessionId)
      return { modes: state.modes, configOptions: state.configOptions }
    })
    .onNotification(acp.methods.agent.session.cancel, (ctx) => {
      state.cancelled.push(ctx.params.sessionId)
      cancels.get(ctx.params.sessionId)?.()
    })
    .onRequest(acp.methods.agent.session.prompt, async (ctx) => {
      if (!state.signedIn) throw acp.RequestError.authRequired()
      const { sessionId } = ctx.params
      const block = ctx.params.prompt[0]
      const text = block?.type === 'text' ? block.text : ''
      state.prompts.push(text)
      state.promptBlocks.push(ctx.params.prompt)
      save(state, sessionId, ...userChunks(ctx.params.prompt, `u-${state.connections}-${userMessages++}`))
      const update = (u: acp.SessionUpdate): Promise<void> => {
        if (u.sessionUpdate !== 'usage_update' && u.sessionUpdate !== 'available_commands_update') save(state, sessionId, u)
        return ctx.client.notify(acp.methods.client.session.update, { sessionId, update: u })
      }
      const cancelled = new Promise<void>((resolve) => cancels.set(sessionId, resolve))
      const steered: string[] = []
      let waiting: ((text: string) => void) | undefined
      steerTo.set(sessionId, (t) => {
        if (waiting) waiting(t)
        else steered.push(t)
        waiting = undefined
      })
      const nextSteer = (): Promise<string> =>
        steered.length > 0 ? Promise.resolve(steered.shift()!) : new Promise((r) => (waiting = r))
      const stopReason = await state.script({
        sessionId,
        text,
        update,
        say: (t, messageId) =>
          update({
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: t },
            ...(messageId ? { messageId } : {})
          }),
        requestPermission: (title, options, signal) =>
          ctx.client.request(acp.methods.client.session.requestPermission, {
            sessionId,
            toolCall: { toolCallId: 'perm', title },
            options: options ?? [
              { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
              { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
              { optionId: 'deny', name: 'Deny', kind: 'reject_once' }
            ]
          }, signal ? { cancellationSignal: signal } : undefined),
        elicit: (params) =>
          ctx.client.request(acp.methods.client.elicitation.create, { mode: 'form', sessionId, ...params } as acp.CreateElicitationRequest),
        cancelled,
        nextSteer,
        raw: (message) => ctx.client.notify('_claude/sdkMessage', { sessionId, message }),
        updateAs: (child, u) => ctx.client.notify(acp.methods.client.session.update, { sessionId: child, update: u }),
        requestPermissionAs: (child, title) =>
          ctx.client.request(acp.methods.client.session.requestPermission, {
            sessionId: child,
            toolCall: { toolCallId: 'child-perm', title },
            options: [
              { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
              { optionId: 'deny', name: 'Deny', kind: 'reject_once' }
            ]
          })
      }).finally(() => steerTo.delete(sessionId))
      return { stopReason }
    })
}

const config: AgentConfig = {
  id: 'fake',
  name: 'Fake Agent',
  command: 'fake-agent',
  args: ['--acp'],
  bypassModeId: 'bypass',
  sessionMeta: () => ({ new: { instructions: 'new' }, load: { instructions: 'load' } })
}

const MODES: acp.SessionModeState = {
  currentModeId: 'default',
  availableModes: [
    { id: 'default', name: 'Default' },
    { id: 'bypass', name: 'Bypass permissions' }
  ]
}

describe('SessionManager', () => {
  let store: Store
  let events: GlossEvent[]
  let state: FakeAgent
  let manager: SessionManager
  let runInTerminal: ReturnType<typeof vi.fn>
  let servers: import('../shared/mcp').McpServer[]

  function makeManager(): SessionManager {
    return new SessionManager({
      store,
      emit: (e) => events.push(e),
      getAgentConfig: () => config,
      agentEnv: () => ({ FAKE: '1' }),
      connect: (_config, _env, handlers) => AgentConnection.open(agentApp(state), handlers),
      withCli: async (c, env) => ({ config: c, env: { ...env, FAKE_CLI: '/installed/fake' } }),
      runInTerminal: runInTerminal as never,
      now: () => 1000,
      mcpServers: () => servers,
      ...(askEnv ? { mcpAskEnv: askEnv } : {}),
      permissionMode: () => permissionMode,
      forkClaude: (sessionId, _cwd, uuid) => forkClaude(state, sessionId, uuid),
      quietJobPollMs: 10
    })
  }

  let permissionMode: 'bypass' | 'agent'
  let askEnv: ((sessionId: string) => { name: string; value: string }[]) | undefined

  beforeEach(() => {
    store = new Store(':memory:')
    events = []
    permissionMode = 'bypass'
    state = fakeAgent()
    servers = []
    askEnv = undefined
    runInTerminal = vi.fn(async () => 0)
    manager = makeManager()
  })

  afterEach(async () => {
    await manager.dispose()
    store.close()
  })

  it('opens locally while startup is blocked and sends only after the shared attachment is configured', async () => {
    state.loadSession = false
    let ready!: () => void
    state.beforeNew = () => new Promise<void>((resolve) => { ready = resolve })
    state.modes = MODES
    const session = manager.startSession('/project', 'claude')
    expect(manager.openSession(session.id).live.attached).toBe(false)
    const sent = manager.send(session.id, 'sent during startup', null)
    await vi.waitFor(() => expect(ready).toBeTypeOf('function'))
    expect(state.prompts).toEqual([])
    expect(store.listMessages(session.id)[0].text).toBe('sent during startup')
    ready()
    await sent
    expect(state.metas.filter((m) => m.method === 'new')).toHaveLength(1)
    expect(state.loads).toEqual([])
    expect(state.modeChanges).toEqual([`${store.getSession(session.id)!.acpSessionId}:bypass`])
    expect(manager.openSession(session.id).live.attached).toBe(true)
    expect(store.listMessages(session.id).filter((m) => m.role === 'user')).toHaveLength(1)
  })

  it('cleans up a session deleted while agent creation is pending', async () => {
    let ready!: () => void
    state.beforeNew = () => new Promise<void>((resolve) => { ready = resolve })
    state.canClose = true
    state.canDelete = true
    const session = manager.startSession('/project', 'claude')
    await vi.waitFor(() => expect(ready).toBeTypeOf('function'))
    await manager.deleteSession(session.id)
    ready()
    await vi.waitFor(() => expect(state.deleted).toHaveLength(1))
    expect(state.closes).toEqual(state.deleted)
    expect(store.getSession(session.id)).toBeUndefined()
    expect(events.filter((e) => e.type === 'session' && e.session.id === session.id)).toHaveLength(1)
  })

  it('preserves a local conversation after startup fails and retries on send', async () => {
    state.beforeNew = async () => { throw acp.RequestError.internalError(undefined, 'startup failed') }
    const session = manager.startSession('/project', 'claude')
    await vi.waitFor(() => expect(events.some((e) => e.type === 'notice' && e.sessionId === session.id)).toBe(true))
    expect(store.getSession(session.id)).toBeDefined()
    await manager.dispose()
    manager = makeManager()
    state.beforeNew = undefined
    await manager.send(session.id, 'try again', null)
    expect(state.prompts).toHaveLength(1)
    expect(manager.openSession(session.id).live.attached).toBe(true)
  })

  it('rewinds a Claude session by forking its saved history before the message', async () => {
    state.canClose = true
    state.promptCapabilities = { embeddedContext: true, image: true }
    const session = await manager.createSession('/project', 'claude')
    const image = { kind: 'image' as const, name: 'keep.png', mimeType: 'image/png', data: 'iVBOR' }
    await manager.send(session.id, 'keep this context', null, [{ kind: 'file', name: 'notes.txt', text: 'retained file context' }, image])
    const keep = store.listMessages(session.id).map((m) => m.id)
    await manager.send(session.id, 'remove this secret turn', null)
    const source = store.getSession(session.id)!.acpSessionId
    const saved = state.transcripts.get(source)
    const target = store.listMessages(session.id).find((m) => m.text === 'remove this secret turn')!
    const removedThread = manager.createThread(session.id, store.listMessages(session.id).at(-1)!.id, { kind: 'selection', start: 0, end: 5, text: 'Hello' })
    await manager.rewindSession(session.id, target.id)
    expect(store.listMessages(session.id).map((m) => m.id)).toEqual(keep)
    expect(store.getThread(removedThread.id)).toBeUndefined()
    const fork = store.getSession(session.id)!.acpSessionId
    expect(fork).toMatch(/^fork-/)
    // The message sent live had no agent id; a replay of the source gave it one.
    expect(state.forks).toEqual([{ sessionId: source, messageId: expect.stringMatching(/^u-/) }])
    expect(state.transcripts.get(source)).toEqual(saved)
    expect(events.some((e) => e.type === 'sessionRewound')).toBe(true)

    await manager.send(session.id, 'continue here', null)
    expect(state.loads.at(-1)).toBe(fork)
    // The agent has the history itself: no transcript or images are resent.
    expect(state.promptBlocks.at(-1)).toEqual([{ type: 'text', text: 'continue here' }])
    const log = store.listMessages(session.id)
    expect(log.map((m) => m.text)).toEqual(['keep this context', 'Hello world', 'continue here', 'Hello world'])
    expect(log.slice(0, 2).map((m) => m.id)).toEqual(keep)
    expect(log[0].attachments).toHaveLength(2)
    // The fork's replay gave the retained user message its new id.
    expect(log[0].acpMessageId).toMatch(/^f1-u-/)

    await manager.dispose()
    manager = makeManager()
    await manager.send(session.id, 'after reconnect', null)
    expect(store.listMessages(session.id).map((m) => m.text)).toEqual(['keep this context', 'Hello world', 'continue here', 'Hello world', 'after reconnect', 'Hello world'])
  })

  it('rewinds a Codex session by forking at the turn before the message', async () => {
    state.script = async ({ say, text }) => { await say(`re: ${text}`, `msg-${text}`); return 'end_turn' }
    const session = await manager.createSession('/project', 'codex')
    await manager.send(session.id, 'one', null)
    await manager.send(session.id, 'two', null)
    await manager.send(session.id, 'three', null)
    const source = store.getSession(session.id)!.acpSessionId
    await manager.rewindSession(session.id, store.listMessages(session.id).find((m) => m.text === 'two')!.id)
    // The agent message's id is known live, so no replay was needed.
    expect(state.forks).toEqual([{ sessionId: source, messageId: 'msg-one' }])
    expect(state.loads).toEqual([])
    expect(store.listMessages(session.id).map((m) => m.text)).toEqual(['one', 're: one'])
    await manager.send(session.id, 'four', null)
    expect(state.prompts.at(-1)).toBe('four')
    expect(store.listMessages(session.id).map((m) => m.text)).toEqual(['one', 're: one', 'four', 're: four'])
  })

  it("forks with the session's load _meta, so Codex keeps its plugin skill roots", async () => {
    state.script = async ({ say, text }) => { await say(`re: ${text}`, `msg-${text}`); return 'end_turn' }
    manager = new SessionManager({
      store,
      emit: (e) => events.push(e),
      getAgentConfig: () => ({ ...config, sessionMeta: () => ({ load: { additionalRoots: ['/plugins/codex'] } }) }),
      agentEnv: () => ({ FAKE: '1' }),
      connect: (_config, _env, handlers) => AgentConnection.open(agentApp(state), handlers),
      runInTerminal: runInTerminal as never,
      now: () => 1000
    })
    const session = await manager.createSession('/project', 'codex')
    await manager.send(session.id, 'one', null)
    await manager.send(session.id, 'two', null)
    await manager.rewindSession(session.id, store.listMessages(session.id).find((m) => m.text === 'two')!.id)
    expect(state.forkMeta).toEqual([{ additionalRoots: ['/plugins/codex'], jetbrains: { air: { fork: { version: 1, messageId: 'msg-one' } } } }])
  })

  it('runs one agent process per profile, and keeps each profile\'s sessions and projects apart', async () => {
    state.script = async ({ say, text }) => { await say(`re: ${text}`, `msg-${text}`); return 'end_turn' }
    let profile = 'default'
    const runs: string[] = []
    const envs: string[] = []
    manager = new SessionManager({
      store,
      emit: (e) => events.push(e),
      getAgentConfig: (run) => { runs.push(run); return { ...config, ...(run.includes('@') ? { profile: run.split('@')[1] } : {}) } },
      agentEnv: (c) => ({ PROFILE: c.profile ?? 'default' }),
      connect: (_c, env, handlers) => { envs.push(env.PROFILE ?? ''); return AgentConnection.open(agentApp(state), handlers) },
      runInTerminal: runInTerminal as never,
      now: () => 1000,
      currentProfile: () => profile
    })
    const home = await manager.createSession('/home-project', 'claude')
    await manager.send(home.id, 'one', null)
    profile = 'work'
    const work = await manager.createSession('/work-project', 'claude')
    await manager.send(work.id, 'two', null)
    expect(work.profile).toBe('work')
    expect(home.profile).toBeUndefined()
    expect(runs).toContain('claude@work')
    expect(envs).toEqual(['default', 'work'])
    // Each profile lists only its own.
    expect(manager.listSessions().map((s) => s.id)).toEqual([work.id])
    expect(manager.listProjects().map((p) => p.path)).toEqual(['/work-project'])
    expect(() => manager.addProject('/home-project')).toThrow(ProjectInOtherProfileError)
    profile = 'default'
    expect(manager.listSessions().map((s) => s.id)).toEqual([home.id])
    // A session keeps its profile's process whatever the window shows.
    await manager.send(work.id, 'three', null)
    expect(envs).toEqual(['default', 'work'])
    // A plain agent id restarts the agent in every profile.
    expect(await manager.restartIdleAgent('claude')).toBe(true)
    await manager.send(work.id, 'four', null)
    expect(envs).toEqual(['default', 'work', 'work'])
  })

  it("gives each session its profile's MCP servers, and forgets a deleted profile's sessions and projects", async () => {
    state.script = async ({ say, text }) => { await say(`re: ${text}`, `msg-${text}`); return 'end_turn' }
    let profile = 'default'
    const asked: string[] = []
    manager = new SessionManager({
      store,
      emit: (e) => events.push(e),
      getAgentConfig: (run) => ({ ...config, ...(run.includes('@') ? { profile: run.split('@')[1] } : {}) }),
      agentEnv: () => ({}),
      connect: (_c, _env, handlers) => AgentConnection.open(agentApp(state), handlers),
      runInTerminal: runInTerminal as never,
      now: () => 1000,
      currentProfile: () => profile,
      mcpServers: (_cwd, p) => { asked.push(p); return [{ name: `${p}-docs`, command: 'docs', args: [], env: [] }] }
    })
    const home = await manager.createSession('/home-project', 'claude')
    profile = 'work'
    const work = await manager.createSession('/work-project', 'claude')
    expect(state.mcpRequests.map((r) => (r.servers as { name: string }[]).map((x) => x.name))).toEqual([['default-docs'], ['work-docs']])
    // A Default session keeps Default's servers while the window shows another profile.
    await manager.send(home.id, 'one', null)
    expect(asked.at(-1)).toBe('default')
    events = []
    await manager.forgetProfile('work')
    expect(store.getSession(work.id)).toBeUndefined()
    expect(events).toContainEqual({ type: 'sessionDeleted', sessionId: work.id })
    expect(manager.listProjects()).toEqual([])
    profile = 'default'
    expect(manager.listSessions().map((s) => s.id)).toEqual([home.id])
  })

  it('starts the agent again from the config its afterStart returns, once', async () => {
    state.script = async ({ say, text }) => { await say(`re: ${text}`, `msg-${text}`); return 'end_turn' }
    const started: string[] = []
    const opened: AgentConnection[] = []
    const trusted = { ...config, name: 'trusted', afterStart: vi.fn(async () => ({ ...config, name: 'again' })) }
    manager = new SessionManager({
      store,
      emit: (e) => events.push(e),
      getAgentConfig: () => ({ ...config, afterStart: async () => trusted }),
      agentEnv: (c) => ({ NAME: c.name }),
      connect: async (_c, env, handlers) => {
        started.push(env.NAME ?? "")
        const conn = await AgentConnection.open(agentApp(state), handlers)
        opened.push(conn)
        return conn
      },
      runInTerminal: runInTerminal as never,
      now: () => 1000
    })
    const session = await manager.createSession('/project', 'codex')
    await manager.send(session.id, 'one', null)
    expect(started).toEqual([config.name, 'trusted'])
    // The replacement's own afterStart doesn't run: one restart at most.
    expect(trusted.afterStart).not.toHaveBeenCalled()
    expect(opened[0].isClosed).toBe(true)
    expect(store.listMessages(session.id).map((m) => m.text)).toEqual(['one', 're: one'])
  })

  it('keeps the agent it started when afterStart fails', async () => {
    state.script = async ({ say, text }) => { await say(`re: ${text}`, `msg-${text}`); return 'end_turn' }
    let starts = 0
    manager = new SessionManager({
      store,
      emit: (e) => events.push(e),
      // The fake agent has no such extension method, so the request is refused.
      getAgentConfig: () => ({ ...config, afterStart: async (conn) => { await conn.extRequest('_codex/hooks/list', { cwd: '/' }); return config } }),
      agentEnv: () => ({}),
      connect: (_c, _e, handlers) => { starts++; return AgentConnection.open(agentApp(state), handlers) },
      runInTerminal: runInTerminal as never,
      now: () => 1000
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const session = await manager.createSession('/project', 'codex')
    await manager.send(session.id, 'one', null)
    expect(starts).toBe(1)
    expect(warn).toHaveBeenCalledWith('[codex] Setup after start failed:', expect.any(String))
    warn.mockRestore()
  })

  it('names the prompt of the turn before when that turn has no agent message', async () => {
    state.canClose = true
    state.script = async () => 'cancelled'
    const session = await manager.createSession('/project', 'codex')
    await manager.send(session.id, 'one', null)
    await manager.send(session.id, 'two', null)
    await manager.rewindSession(session.id, store.listMessages(session.id).find((m) => m.text === 'two')!.id)
    expect(state.forks).toEqual([{ sessionId: expect.any(String), messageId: expect.stringMatching(/^u-/) }])
    expect(store.listMessages(session.id).map((m) => m.text)).toEqual(['one'])
  })

  it('starts a new agent session when rewinding to the first message, without waiting for cleanup', async () => {
    state.canClose = true
    const session = await manager.createSession('/project', 'claude')
    await manager.send(session.id, 'remove immediately', null)
    const target = store.listMessages(session.id)[0]
    let release!: () => void
    const close = vi.spyOn(AgentConnection.prototype, 'closeSession').mockReturnValueOnce(new Promise<void>((resolve) => { release = resolve }))
    try {
      await manager.rewindSession(session.id, target.id)
      expect(close).toHaveBeenCalledWith(session.acpSessionId)
      expect(store.listMessages(session.id)).toEqual([])
      expect(store.getSession(session.id)?.acpSessionId).toMatch(/^gloss-new:/)
    } finally { release(); close.mockRestore() }
    await manager.send(session.id, 'fresh start', null)
    expect(state.prompts.at(-1)).toBe('fresh start')
    expect(store.listMessages(session.id).map((m) => m.text)).toEqual(['fresh start', 'Hello world'])
  })

  it('leaves the conversation as it was when the agent cannot fork it', async () => {
    state.script = async ({ say, text }) => { await say(`re: ${text}`, `msg-${text}`); return 'end_turn' }
    const session = await manager.createSession('/project', 'codex')
    await manager.send(session.id, 'one', null)
    await manager.send(session.id, 'two', null)
    const before = store.listMessages(session.id)
    const acpSessionId = store.getSession(session.id)!.acpSessionId
    state.transcripts.set(acpSessionId, [])
    await expect(manager.rewindSession(session.id, before[2].id)).rejects.toThrow('was not found')
    expect(store.listMessages(session.id)).toEqual(before)
    expect(store.getSession(session.id)?.acpSessionId).toBe(acpSessionId)
    expect(events.some((e) => e.type === 'sessionRewound')).toBe(false)
  })

  it('rewinds again before the fork is loaded', async () => {
    const session = await manager.createSession('/project', 'claude')
    for (const text of ['one', 'two', 'three']) await manager.send(session.id, text, null)
    await manager.rewindSession(session.id, store.listMessages(session.id).find((m) => m.text === 'three')!.id)
    const fork = store.getSession(session.id)!.acpSessionId
    await manager.rewindSession(session.id, store.listMessages(session.id).find((m) => m.text === 'two')!.id)
    // The first fork was loaded for its ids, then forked in turn.
    expect(state.forks.at(-1)).toEqual({ sessionId: fork, messageId: expect.stringMatching(/^f1-/) })
    await manager.send(session.id, 'four', null)
    expect(store.listMessages(session.id).map((m) => m.text)).toEqual(['one', 'Hello world', 'four', 'Hello world'])
  })

  it('keeps the fork to retry when loading it fails', async () => {
    const session = await manager.createSession('/project', 'claude')
    await manager.send(session.id, 'keep', null)
    await manager.send(session.id, 'remove', null)
    await manager.rewindSession(session.id, store.listMessages(session.id).find((m) => m.text === 'remove')!.id)
    const fork = store.getSession(session.id)!.acpSessionId
    state.failLoad = true
    expect((await manager.send(session.id, 'continue', null)).error).toContain('transcript unreadable')
    state.failLoad = false
    const failed = store.listMessages(session.id).find((m) => m.text === 'continue')!
    expect((await manager.retry(session.id, failed.id)).error).toBeUndefined()
    expect(store.getSession(session.id)?.acpSessionId).toBe(fork)
    expect(state.prompts.at(-1)).toBe('continue')
    expect(store.listMessages(session.id).map((m) => m.text)).toEqual(['keep', 'Hello world', 'continue', 'Hello world'])
  })

  it('offers rewind only on agents that fork, and not to steered messages or before an older reconstruction', async () => {
    const other = await manager.createSession('/project', 'opencode')
    expect(() => manager.rewindPoints(other.id)).toThrow("Fake Agent doesn't support rewind.")
    await expect(manager.rewindSession(other.id, 'x')).rejects.toThrow("Fake Agent doesn't support rewind.")
    const session = await manager.createSession('/project', 'claude')
    const add = (seq: number, text: string, steered?: true): void =>
      store.insertMessage({ id: text, sessionId: session.id, seq, role: 'user', text, threadId: null, ...(steered ? { steered } : {}) })
    add(0, 'old one')
    add(1, 'old two')
    store.rewindLog(session.id, 2, 2, null)
    add(2, 'carried the transcript')
    add(3, 'after')
    add(4, 'steered', true)
    add(5, 'latest')
    expect(manager.rewindPoints(session.id).map((p) => p.text)).toEqual(['latest', 'after'])
    await expect(manager.rewindSession(session.id, 'carried the transcript')).rejects.toThrow('no longer exists')
  })

  it('still sends the transcript of a rewind an older Gloss saved but never sent', async () => {
    const session = await manager.createSession('/project', 'claude')
    store.insertMessage({ id: 'old', sessionId: session.id, seq: 0, role: 'user', text: 'old', threadId: null })
    store.rewindLog(session.id, 1, 1, { text: 'retained transcript\n', images: [] })
    store.updateSession(session.id, { acpSessionId: 'gloss-rewind:legacy' })
    await manager.dispose()
    manager = makeManager()
    await manager.send(session.id, 'next', null)
    expect(state.prompts.at(-1)).toBe('retained transcript\nnext')
    expect(store.rewindState(session.id)?.context).toBeNull()
    expect(store.listMessages(session.id).map((m) => m.text)).toEqual(['old', 'next', 'Hello world'])
  })

  it('finishes cancellation without waiting for agent session listing', async () => {
    state.script = async ({ cancelled }) => { await cancelled; return 'cancelled' }
    const session = await manager.createSession('/project', 'claude')
    const sending = manager.send(session.id, 'cancel promptly', null)
    await vi.waitFor(() => expect(state.prompts).toHaveLength(1))
    const listing = vi.spyOn(AgentConnection.prototype, 'findSession')
    try {
      await manager.cancel(session.id)
      expect((await sending).stopReason).toBe('cancelled')
      expect(listing).not.toHaveBeenCalled()
      expect(store.listMessages(session.id)[0].outcome).toBe('cancelled')
    } finally { listing.mockRestore() }
  })

  it('refuses rewind while a turn or queued messages are pending', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    state.script = async () => { await gate; return 'end_turn' }
    const session = await manager.createSession('/project', 'claude')
    const sending = manager.send(session.id, 'working', null)
    await vi.waitFor(() => expect(state.prompts).toHaveLength(1))
    const target = store.listMessages(session.id)[0]
    await expect(manager.rewindSession(session.id, target.id)).rejects.toThrow('running turn')
    release()
    await sending
  })

  it('keeps a running turn on its MCP configuration and reloads for the queued follow-up', async () => {
    state.canClose = true
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    state.script = async ({ say }) => { await gate; await say('done'); return 'end_turn' }
    const session = await manager.createSession('/project', 'claude')
    const first = manager.send(session.id, 'first', null)
    await vi.waitFor(() => expect(state.prompts).toHaveLength(1))
    servers = [{ name: 'next-tools', command: '/tools/mcp', args: [], env: [] }]
    await manager.refreshSession(session.id)
    expect(state.closes).toEqual([])
    expect(await manager.send(session.id, 'next', null)).toEqual({ queued: true })
    release()
    await first
    await vi.waitFor(() => expect(events.filter((e) => e.type === 'turnEnd' && e.sessionId === session.id)).toHaveLength(2))
    expect(state.mcpRequests).toEqual([{ method: 'new', servers: [] }, { method: 'load', servers }])
    expect(state.prompts).toEqual(['first', 'next'])
  })

  it('passes project MCP servers to creation and resume, preserving threads', async () => {
    servers = [{ name: 'tools', command: '/tools/mcp', args: ['--local'], env: [{ name: 'MODE', value: 'test' }] }]
    const session = await manager.createSession('/project', 'claude')
    await manager.send(session.id, 'hello', null)
    const answer = store.listMessages(session.id).find((m) => m.role === 'agent')!
    const thread = manager.createThread(session.id, answer.id, { kind: 'selection', start: 0, end: 5, text: 'Hello' })
    await manager.dispose()
    manager = makeManager()
    await manager.send(session.id, 'again', thread.id)
    expect(state.mcpRequests).toEqual([{ method: 'new', servers }, { method: 'load', servers }])
    expect(store.listThreads(session.id)).toContainEqual(thread)
  })

  it("gives each session's stdio MCP servers its own variables for asking through Gloss", async () => {
    askEnv = (id) => [{ name: 'GLOSS_MCP_URL', value: 'http://127.0.0.1:1' }, { name: 'GLOSS_MCP_TOKEN', value: `token-${id}` }]
    await manager.dispose()
    manager = makeManager()
    servers = [
      { name: 'tools', command: '/tools/mcp', args: [], env: [{ name: 'MODE', value: 'test' }, { name: 'GLOSS_MCP_TOKEN', value: 'forged' }] },
      { type: 'http', name: 'remote', url: 'https://example.com/mcp', headers: [] }
    ]
    state.mcpCapabilities = { http: true }
    const a = await manager.createSession('/project', 'claude')
    const b = await manager.createSession('/project', 'claude')
    const stdio = (i: number) => state.mcpRequests[i].servers[0]
    expect(stdio(0)).toEqual({ name: 'tools', command: '/tools/mcp', args: [], env: [{ name: 'MODE', value: 'test' }, ...askEnv(a.id)] })
    expect(stdio(1)).toMatchObject({ env: [{ name: 'MODE', value: 'test' }, ...askEnv(b.id)] })
    // Remote servers can't reach Gloss's local endpoint, and don't get the token.
    expect(state.mcpRequests[0].servers[1]).toEqual(servers[1])
  })

  it('rejects unsupported MCP transport before creating a session', async () => {
    servers = [{ type: 'sse', name: 'remote', url: 'https://example.com/mcp', headers: [] }]
    await expect(manager.createSession('/project', 'codex')).rejects.toThrow(/does not support SSE/)
    expect(state.mcpRequests).toEqual([])
    expect(store.listSessions()).toEqual([])
    state.mcpCapabilities = { sse: true }
    await manager.restartIdleAgent('codex')
    await manager.createSession('/project', 'codex')
    expect(state.mcpRequests[0].servers).toEqual(servers)
  })

  it('reloads changed MCP settings before the next prompt without replacing the session', async () => {
    state.canClose = true
    const session = await manager.createSession('/project', 'claude')
    await manager.send(session.id, 'first', null)
    servers = [{ name: 'new-tools', command: '/tools/mcp', args: [], env: [] }]
    await manager.send(session.id, 'second', null)
    expect(state.closes).toEqual([session.acpSessionId])
    expect(state.mcpRequests.at(-1)).toEqual({ method: 'load', servers })
    expect(store.getSession(session.id)?.acpSessionId).toBe(session.acpSessionId)
    expect(store.listMessages(session.id).filter((m) => m.role === 'user').map((m) => m.text)).toEqual(['first', 'second'])
  })

  it('creates a session, streams a turn and persists it', async () => {
    const session = await manager.createSession('/work/shop', 'fake')
    expect(session).toMatchObject({ agentId: 'fake', cwd: '/work/shop', title: 'shop' })
    expect(manager.listSessions()).toEqual([session])

    const result = await manager.send(session.id, 'Review the order service', null)
    expect(result).toEqual({ stopReason: 'end_turn' })
    expect(state.prompts).toEqual(['Review the order service'])

    const view = manager.openSession(session.id)
    expect(view.session.title).toBe('Review the order service')
    expect(view.turn).toBeNull()
    expect(view.messages.map((m) => [m.seq, m.role, m.text, m.threadId])).toEqual([
      [0, 'user', 'Review the order service', null],
      [1, 'agent', 'Hello world', null]
    ])
    expect(view.messages[0].wireText).toBe('Review the order service')

    const types = events.map((e) => e.type)
    expect(types.indexOf('turnStart')).toBeLessThan(types.indexOf('turnEnd'))
    expect(events.at(-1)).toEqual({
      type: 'turnEnd',
      sessionId: session.id,
      threadId: null,
      stopReason: 'end_turn'
    })
  })

  it('writes streamed text before anything reads the log, and on close', async () => {
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    state.script = async ({ say }) => {
      await say('first ', 'answer')
      await say('second', 'answer')
      await held
      return 'end_turn'
    }
    const session = await manager.createSession('/w', 'fake')
    const turn = manager.send(session.id, 'go', null)
    await vi.waitFor(() => expect(events.some((e) => e.type === 'messageText')).toBe(true))
    // Opened mid-turn: the log has the text so far, and later additions apply at its end.
    expect(manager.openSession(session.id).messages.at(-1)?.text).toBe('first second')
    expect(store.search({ query: 'second', scope: 'all', kind: 'agent' }).results).toHaveLength(1)
    release()
    await turn
  })

  it("gives a sent image's data by message and index", () => {
    store.insertSession({ id: 'img', agentId: 'fake', acpSessionId: 'img', cwd: '/w', title: 'img', createdAt: 1 })
    store.insertMessage({ id: 'shot', sessionId: 'img', seq: 0, role: 'user', text: 'look', threadId: null, attachments: [{ kind: 'file', name: 'n.txt', text: 'x' }, { kind: 'image', name: 's.png', mimeType: 'image/png', data: 'QUJD' }] })
    expect(manager.imageData('shot', 1)).toBe('QUJD')
    expect(() => manager.imageData('shot', 0)).toThrow('no longer there')
    expect(() => manager.imageData('gone', 0)).toThrow('no longer there')
  })

  it('orders text and tool calls in one sequence, splitting text at tool calls', async () => {
    state.script = async ({ say, update }) => {
      await say('Let me look.')
      await update({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Read orders.ts', kind: 'read', status: 'pending' })
      await update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' })
      await say('Found it.')
      return 'end_turn'
    }
    const session = await manager.createSession('/w', 'fake')
    await manager.send(session.id, 'go', null)

    const view = manager.openSession(session.id)
    expect(view.messages.map((m) => [m.seq, m.text])).toEqual([
      [0, 'go'],
      [1, 'Let me look.'],
      [3, 'Found it.']
    ])
    expect(view.toolCalls).toEqual([
      {
        id: 't1',
        sessionId: session.id,
        messageSeq: 2,
        threadId: null,
        title: 'Read orders.ts',
        kind: 'read',
        status: 'completed'
      }
    ])
  })

  it('starts a new agent message when the ACP messageId changes', async () => {
    state.script = async ({ say }) => {
      await say('one', 'm1')
      await say(' more', 'm1')
      await say('two', 'm2')
      return 'end_turn'
    }
    const session = await manager.createSession('/w', 'fake')
    await manager.send(session.id, 'go', null)
    const agentMessages = manager.openSession(session.id).messages.filter((m) => m.role === 'agent')
    expect(agentMessages.map((m) => [m.text, m.acpMessageId])).toEqual([
      ['one more', 'm1'],
      ['two', 'm2']
    ])
  })

  it('cancels a running turn with session/cancel', async () => {
    state.script = async ({ say, cancelled }) => {
      await say('Working')
      await cancelled
      return 'cancelled'
    }
    const session = await manager.createSession('/w', 'fake')
    const turn = manager.send(session.id, 'long task', null)
    await vi.waitFor(() => expect(manager.openSession(session.id).messages).toHaveLength(2))
    expect(manager.openSession(session.id).turn).toEqual({ threadId: null })

    await manager.cancel(session.id)
    await expect(turn).resolves.toEqual({ stopReason: 'cancelled' })
    expect(manager.openSession(session.id).turn).toBeNull()
  })

  it('omits Codex MCP startup reports from live turns and replay, preserving actual MCP calls', async () => {
    state.script = async ({ update, say }) => {
      await update({ sessionUpdate: 'tool_call', toolCallId: 'mcp_startup.UnityMCP.test', title: 'mcp__UnityMCP__startup', status: 'failed' })
      await update({ sessionUpdate: 'tool_call_update', toolCallId: 'mcp_startup.UnityMCP.test', status: 'failed' })
      await update({ sessionUpdate: 'tool_call', toolCallId: 'actual-mcp-call', title: 'mcp__UnityMCP__startup', status: 'failed' })
      await say('Still works')
      return 'end_turn'
    }
    const session = await manager.createSession('/w', 'codex')
    await manager.send(session.id, 'hello', null)
    expect(store.listToolCalls(session.id).map((t) => t.id)).toEqual(['actual-mcp-call'])
    expect(events.filter((e) => e.type === 'toolCall').map((e) => e.toolCall.id)).toEqual(['actual-mcp-call'])
    await manager.dispose()
    manager = makeManager()
    await manager.send(session.id, 'resume', null)
    expect(store.listToolCalls(session.id).map((t) => t.id)).toEqual(['actual-mcp-call'])
    expect(manager.openSession(session.id).messages.some((m) => m.text === 'Still works')).toBe(true)
  })

  describe('background jobs', () => {
    const tasks = (...ids: string[]): Record<string, unknown> => ({ subtype: 'background_tasks_changed', tasks: ids.map((task_id) => ({ task_id })) })
    const state_ = (value: string): Record<string, unknown> => ({ subtype: 'session_state_changed', state: value })
    const lastTurnEnd = (sessionId: string): Extract<GlossEvent, { type: 'turnEnd' }> | undefined =>
      events.filter((e): e is Extract<GlossEvent, { type: 'turnEnd' }> => e.type === 'turnEnd' && e.sessionId === sessionId).at(-1)
    const turnEnds = (sessionId: string): number => events.filter((e) => e.type === 'turnEnd' && e.sessionId === sessionId).length

    /** Runs a turn that leaves `ids` running as Claude Code tasks, and hands back the agent's line. */
    async function startClaudeJobs(sessionId: string, threadId: string | null, ...ids: string[]): Promise<Parameters<Script>[0]> {
      let agent!: Parameters<Script>[0]
      state.script = async (ctx) => {
        agent = ctx
        await ctx.raw(state_('running'))
        await ctx.raw(tasks(...ids))
        await ctx.say('Started.')
        return 'end_turn'
      }
      await manager.send(sessionId, 'start it', threadId)
      await agent.raw(state_('idle'))
      return agent
    }

    it('keeps a session working while Claude Code runs a job, then shows its follow-up', async () => {
      const session = await manager.createSession('/w', 'fake')
      const agent = await startClaudeJobs(session.id, null, 'job')
      expect(lastTurnEnd(session.id)).toMatchObject({ stopReason: 'end_turn', jobsRunning: true })
      await vi.waitFor(() => expect(manager.openSession(session.id).background).toEqual([null]))
      expect(manager.openSession(session.id).turn).toBeNull()
      expect(manager.activity()[session.id]).toMatchObject({ turn: undefined, jobs: 1 })
      expect(manager.isAgentBusy('fake')).toBe(true)

      await agent.raw(tasks())
      await agent.raw(state_('running'))
      await vi.waitFor(() => expect(manager.openSession(session.id).turn).toEqual({ threadId: null }))
      expect(manager.openSession(session.id).background).toEqual([])
      await agent.say('The job finished.', 'follow-up')
      await agent.raw(state_('idle'))
      await vi.waitFor(() => expect(manager.openSession(session.id).turn).toBeNull())
      expect(store.listMessages(session.id).at(-1)).toMatchObject({ role: 'agent', text: 'The job finished.', threadId: null })
      expect(lastTurnEnd(session.id)).toEqual({ type: 'turnEnd', sessionId: session.id, threadId: null, stopReason: 'end_turn' })
      expect(manager.isAgentBusy('fake')).toBe(false)
    })

    it("ignores Claude Code's own housekeeping tasks", async () => {
      const session = await manager.createSession('/w', 'fake')
      state.script = async ({ raw }) => {
        await raw({ subtype: 'background_tasks_changed', tasks: [{ task_id: 'chore', ambient: true }] })
        return 'end_turn'
      }
      await manager.send(session.id, 'hi', null)
      expect(manager.openSession(session.id).background).toEqual([])
      expect(lastTurnEnd(session.id)).not.toHaveProperty('jobsRunning')
    })

    it('puts the follow-up in the thread that started the job', async () => {
      const session = await manager.createSession('/w', 'fake')
      state.script = async ({ say }) => {
        await say('Hello')
        return 'end_turn'
      }
      await manager.send(session.id, 'hi', null)
      const anchor = store.listMessages(session.id).at(-1)!
      const thread = manager.createThread(session.id, anchor.id, { kind: 'selection', start: 0, end: 5, text: 'Hello' })
      const agent = await startClaudeJobs(session.id, thread.id, 'job')
      await vi.waitFor(() => expect(manager.openSession(session.id).background).toEqual([thread.id]))

      await agent.raw(tasks())
      await agent.raw(state_('running'))
      await vi.waitFor(() => expect(manager.openSession(session.id).turn).toEqual({ threadId: thread.id }))
      await agent.say('Done.', 'follow-up')
      await agent.raw(state_('idle'))
      await vi.waitFor(() => expect(manager.openSession(session.id).turn).toBeNull())
      expect(store.listMessages(session.id).at(-1)).toMatchObject({ text: 'Done.', threadId: thread.id })
    })

    it('runs a message queued during a follow-up once it ends', async () => {
      const session = await manager.createSession('/w', 'fake')
      const agent = await startClaudeJobs(session.id, null, 'job')
      await agent.raw(tasks())
      await agent.raw(state_('running'))
      await vi.waitFor(() => expect(manager.openSession(session.id).turn).toEqual({ threadId: null }))
      state.script = async () => 'end_turn'
      await expect(manager.send(session.id, 'next', null)).resolves.toEqual({ queued: true })
      await agent.raw(state_('idle'))
      await vi.waitFor(() => expect(state.prompts.at(-1)).toBe('next'))
    })

    it('stops a follow-up at once, since no prompt answers for it', async () => {
      const session = await manager.createSession('/w', 'fake')
      const agent = await startClaudeJobs(session.id, null, 'job')
      await agent.raw(tasks())
      await agent.raw(state_('running'))
      await vi.waitFor(() => expect(manager.openSession(session.id).turn).toEqual({ threadId: null }))
      await manager.cancel(session.id)
      expect(manager.openSession(session.id).turn).toBeNull()
      expect(lastTurnEnd(session.id)).toMatchObject({ stopReason: 'cancelled' })
    })

    it('says the work is over when a job ends and the agent has nothing to add', async () => {
      const session = await manager.createSession('/w', 'fake')
      const agent = await startClaudeJobs(session.id, null, 'job')
      const before = turnEnds(session.id)
      await agent.raw(tasks())
      await vi.waitFor(() => expect(turnEnds(session.id)).toBe(before + 1), { timeout: 3000 })
      expect(lastTurnEnd(session.id)).toEqual({ type: 'turnEnd', sessionId: session.id, threadId: null, stopReason: 'end_turn' })
    })

    it('keeps the dot on between a job ending and its follow-up', async () => {
      const session = await manager.createSession('/w', 'fake')
      const agent = await startClaudeJobs(session.id, null, 'job')
      const seen = (): GlossEvent[] => events.filter((e) => (e.type === 'background' || e.type === 'turnStart') && e.sessionId === session.id)
      const before = seen().length
      await agent.raw(tasks())
      await agent.raw(state_('running'))
      await vi.waitFor(() => expect(manager.openSession(session.id).turn).toEqual({ threadId: null }))
      // The turn starts before the job's dot goes.
      expect(seen().slice(before).map((e) => e.type)).toEqual(['turnStart', 'background'])
      await agent.raw(state_('idle'))
    })

    it('still says the work is over when a reload comes between a job ending and that', async () => {
      state.canClose = true
      const session = await manager.createSession('/w', 'fake')
      const agent = await startClaudeJobs(session.id, null, 'job')
      const before = turnEnds(session.id)
      await agent.raw(tasks())
      await vi.waitFor(() => expect(manager.openSession(session.id).background).toEqual([]))
      await manager.restartSession(session.id)
      await vi.waitFor(() => expect(turnEnds(session.id)).toBe(before + 1), { timeout: 3000 })
    })

    it("doesn't restart an agent that runs a job, or reload its session", async () => {
      state.canList = true
      state.canClose = true
      const session = await manager.createSession('/w', 'fake')
      const agent = await startClaudeJobs(session.id, null, 'job')
      await vi.waitFor(() => expect(manager.openSession(session.id).background).toEqual([null]))
      const connections = state.connections
      await expect(manager.restartIdleAgent('fake')).resolves.toBe(false)
      await expect(manager.restartIdleAgent('fake', true)).resolves.toBe(false)
      expect(state.connections).toBe(connections)

      state.updatedAt.set(store.getSession(session.id)!.acpSessionId, 'changed elsewhere')
      await manager.refreshSession(session.id)
      expect(state.closes).toEqual([])

      await agent.raw(tasks())
      await expect(manager.restartIdleAgent('fake')).resolves.toBe(true)
    })

    it('treats a tool call left running as a job when the agent says so, and records its end', async () => {
      const original = config.toolCallsOutliveTurns
      config.toolCallsOutliveTurns = true
      try {
        const session = await manager.createSession('/w', 'fake')
        let update!: Parameters<Script>[0]['update']
        state.script = async (ctx) => {
          update = ctx.update
          await ctx.update({ sessionUpdate: 'tool_call', toolCallId: 'job', title: 'npm start', status: 'in_progress' })
          await ctx.update({ sessionUpdate: 'tool_call', toolCallId: 'cut', title: 'npm test', status: 'pending' })
          return 'end_turn'
        }
        await manager.send(session.id, 'start it', null)
        const statuses = (): Record<string, string> => Object.fromEntries(store.listToolCalls(session.id).map((t) => [t.id, t.status]))
        expect(statuses()).toEqual({ job: 'in_progress', cut: 'failed' })
        expect(lastTurnEnd(session.id)).toMatchObject({ jobsRunning: true })
        await vi.waitFor(() => expect(manager.openSession(session.id).background).toEqual([null]))

        // Output alone changes nothing Gloss shows.
        const before = events.length
        await update({ sessionUpdate: 'tool_call_update', toolCallId: 'job', _meta: { terminal_output_delta: {} } })
        await vi.waitFor(() => expect(events.length).toBe(before))

        const ends = turnEnds(session.id)
        await update({ sessionUpdate: 'tool_call_update', toolCallId: 'job', status: 'completed' })
        await vi.waitFor(() => expect(statuses().job).toBe('completed'))
        expect(manager.openSession(session.id).background).toEqual([])
        await vi.waitFor(() => expect(turnEnds(session.id)).toBe(ends + 1), { timeout: 3000 })
      } finally {
        config.toolCallsOutliveTurns = original
      }
    })

    describe('from an agent that reports nothing more about them', () => {
      const jobResult = (id: string): acp.SessionUpdate => ({
        sessionUpdate: 'tool_call_update',
        toolCallId: id,
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'Moved to the background.' } }]
      })
      let original: AgentConfig['quietJobResult']
      beforeEach(() => {
        original = config.quietJobResult
        config.quietJobResult = /^Moved to the background/
        state.canList = true
      })
      afterEach(() => {
        config.quietJobResult = original
      })

      it('watches the history for its end, and shows the answer in the thread that started it', async () => {
        const session = await manager.createSession('/w', 'fake')
        let agent!: Parameters<Script>[0]
        state.script = async (ctx) => {
          agent = ctx
          await ctx.say('Hello', 'first')
          return 'end_turn'
        }
        await manager.send(session.id, 'hi', null)
        const anchor = store.listMessages(session.id).at(-1)!
        const thread = manager.createThread(session.id, anchor.id, { kind: 'selection', start: 0, end: 5, text: 'Hello' })
        state.script = async (ctx) => {
          agent = ctx
          await ctx.update({ sessionUpdate: 'tool_call', toolCallId: 'job', title: 'npm start', status: 'in_progress' })
          await ctx.update(jobResult('job'))
          await ctx.say('Started.', 'second')
          return 'end_turn'
        }
        await manager.send(session.id, 'start it', thread.id)
        expect(lastTurnEnd(session.id)).toMatchObject({ jobsRunning: true })
        await vi.waitFor(() => expect(manager.openSession(session.id).background).toEqual([thread.id]))
        const ends = turnEnds(session.id)
        const loads = state.loads.length

        // Nothing changes: it keeps running.
        await new Promise((r) => setTimeout(r, 100))
        expect(manager.openSession(session.id).background).toEqual([thread.id])
        expect(state.loads).toHaveLength(loads)

        // The agent answers on its own. Gloss hears nothing, but the history moves.
        await agent.say('The job finished.', 'third')
        await vi.waitFor(() => expect(manager.openSession(session.id).background).toEqual([]))
        await vi.waitFor(() => expect(store.listMessages(session.id).at(-1)).toMatchObject({ text: 'The job finished.', threadId: thread.id }))
        expect(state.closes).toEqual([])
        await vi.waitFor(() => expect(turnEnds(session.id)).toBe(ends + 1), { timeout: 3000 })
        expect(lastTurnEnd(session.id)).toMatchObject({ threadId: thread.id, stopReason: 'end_turn' })
      })

      it('sees a job end during its own turn from a second reply with no tool between', async () => {
        const session = await manager.createSession('/w', 'fake')
        state.script = async ({ update, say }) => {
          await update({ sessionUpdate: 'tool_call', toolCallId: 'job', title: 'npm start', status: 'in_progress' })
          await update(jobResult('job'))
          await say('Started.', 'one')
          await say('It already finished.', 'two')
          return 'end_turn'
        }
        await manager.send(session.id, 'start it', null)
        expect(manager.openSession(session.id).background).toEqual([])
        expect(lastTurnEnd(session.id)).not.toHaveProperty('jobsRunning')
      })

      it("doesn't take replies around another tool for a job's end", async () => {
        const session = await manager.createSession('/w', 'fake')
        state.script = async ({ update, say }) => {
          await update({ sessionUpdate: 'tool_call', toolCallId: 'job', title: 'npm start', status: 'in_progress' })
          await update(jobResult('job'))
          await say('Started.', 'one')
          await update({ sessionUpdate: 'tool_call', toolCallId: 'read', title: 'Read a.ts', status: 'completed' })
          await say('And read a file.', 'two')
          return 'end_turn'
        }
        await manager.send(session.id, 'start it', null)
        expect(manager.openSession(session.id).background).toEqual([null])
      })

      it("stops tracking an earlier turn's job when another turn ends", async () => {
        const session = await manager.createSession('/w', 'fake')
        state.script = async ({ update }) => {
          await update({ sessionUpdate: 'tool_call', toolCallId: 'job', title: 'npm start', status: 'in_progress' })
          await update(jobResult('job'))
          return 'end_turn'
        }
        await manager.send(session.id, 'start it', null)
        expect(manager.openSession(session.id).background).toEqual([null])
        state.script = async ({ say }) => {
          await say('Something else.', 'other')
          return 'end_turn'
        }
        await manager.send(session.id, 'next', null)
        expect(manager.openSession(session.id).background).toEqual([])
        expect(lastTurnEnd(session.id)).not.toHaveProperty('jobsRunning')
      })

      it("keeps a tool call left running as a quiet job (Antigravity's background command), and reloads once it ends", async () => {
        config.quietToolCallsOutliveTurns = true
        try {
          const session = await manager.createSession('/w', 'fake')
          let agent!: Parameters<Script>[0]
          state.script = async (ctx) => {
            agent = ctx
            await ctx.update({ sessionUpdate: 'tool_call', toolCallId: 'job', title: 'ping', status: 'in_progress' })
            await ctx.say('Started.', 'one')
            return 'end_turn'
          }
          await manager.send(session.id, 'start it', null)
          expect(store.listToolCalls(session.id)[0]?.status).toBe('in_progress')
          expect(lastTurnEnd(session.id)).toMatchObject({ jobsRunning: true })
          expect(manager.openSession(session.id).background).toEqual([null])

          // Nothing comes over ACP; the history moves when the agent answers on its own.
          await agent.update({ sessionUpdate: 'tool_call_update', toolCallId: 'job', status: 'completed' })
          await agent.say('Average 1 ms.', 'two')
          await vi.waitFor(() => expect(manager.openSession(session.id).background).toEqual([]))
          await vi.waitFor(() => expect(store.listMessages(session.id).at(-1)).toMatchObject({ text: 'Average 1 ms.' }))
          expect(store.listToolCalls(session.id)[0]?.status).toBe('completed')
        } finally {
          config.quietToolCallsOutliveTurns = undefined
        }
      })

      it("takes a tool call by its title for a quiet job (Antigravity's subagents)", async () => {
        config.quietJobTitle = /^Run invoke_subagent$/
        try {
          const session = await manager.createSession('/w', 'fake')
          state.script = async ({ update, say }) => {
            await update({ sessionUpdate: 'tool_call', toolCallId: 'sub', title: 'Run invoke_subagent', status: 'in_progress' })
            await update({ sessionUpdate: 'tool_call_update', toolCallId: 'sub', status: 'completed' })
            await say('Invoked.', 'one')
            return 'end_turn'
          }
          await manager.send(session.id, 'delegate', null)
          expect(manager.openSession(session.id).background).toEqual([null])
        } finally {
          config.quietJobTitle = undefined
        }
      })
    })

    it('still fails a tool call left running by a turn that ended badly', async () => {
      const original = config.toolCallsOutliveTurns
      config.toolCallsOutliveTurns = true
      try {
        const session = await manager.createSession('/w', 'fake')
        state.script = async ({ update }) => {
          await update({ sessionUpdate: 'tool_call', toolCallId: 'cut', title: 'npm test', status: 'in_progress' })
          return 'max_tokens'
        }
        await manager.send(session.id, 'test', null)
        expect(store.listToolCalls(session.id)[0]?.status).toBe('failed')
        expect(manager.openSession(session.id).background).toEqual([])
      } finally {
        config.toolCallsOutliveTurns = original
      }
    })

    it('forgets a dead agent process\'s jobs and ends the turn it started on its own', async () => {
      const session = await manager.createSession('/w', 'fake')
      const agent = await startClaudeJobs(session.id, null, 'job')
      await agent.raw(state_('running'))
      await vi.waitFor(() => expect(manager.openSession(session.id).turn).toEqual({ threadId: null }))
      await manager.dispose()
      await vi.waitFor(() => expect(lastTurnEnd(session.id)).toMatchObject({ error: 'The agent process ended.' }))
      expect(manager.activity()[session.id]?.jobs ?? 0).toBe(0)
    })
  })

  describe('restarting a session', () => {
    it('closes the session on the agent and loads it again, keeping the conversation', async () => {
      state.canClose = true
      state.script = async ({ say }) => {
        await say('Hello')
        return 'end_turn'
      }
      const session = await manager.createSession('/w', 'fake')
      await manager.send(session.id, 'hi', null)
      const acpId = store.getSession(session.id)!.acpSessionId
      const messages = store.listMessages(session.id).map((m) => m.text)

      await manager.restartSession(session.id)
      expect(state.closes).toEqual([acpId])
      expect(state.loads).toEqual([acpId])
      expect(store.getSession(session.id)!.acpSessionId).toBe(acpId)
      expect(store.listMessages(session.id).map((m) => m.text)).toEqual(messages)
      expect(manager.openSession(session.id).live.attached).toBe(true)
    })

    it('stops the session\'s jobs', async () => {
      state.canClose = true
      let raw!: Parameters<Script>[0]['raw']
      state.script = async (ctx) => {
        raw = ctx.raw
        await raw({ subtype: 'background_tasks_changed', tasks: [{ task_id: 'job' }] })
        return 'end_turn'
      }
      const session = await manager.createSession('/w', 'fake')
      await manager.send(session.id, 'start it', null)
      await vi.waitFor(() => expect(manager.openSession(session.id).background).toEqual([null]))
      const ends = events.filter((e) => e.type === 'turnEnd').length

      await manager.restartSession(session.id)
      expect(manager.openSession(session.id).background).toEqual([])
      expect(events).toContainEqual({ type: 'background', sessionId: session.id, threads: [] })
      // Stopping it isn't the agent finishing: no chime.
      await new Promise((r) => setTimeout(r, 1700))
      expect(events.filter((e) => e.type === 'turnEnd').length).toBe(ends)
    })

    it('waits for a running turn', async () => {
      state.canClose = true
      let finish!: () => void
      state.script = () => new Promise((resolve) => (finish = () => resolve('end_turn')))
      const session = await manager.createSession('/w', 'fake')
      const turn = manager.send(session.id, 'long', null)
      await vi.waitFor(() => expect(state.prompts).toEqual(['long']))
      await expect(manager.restartSession(session.id)).rejects.toThrow('Stop the turn')
      expect(state.closes).toEqual([])
      finish()
      await turn
    })

    it("says so when the agent can't close a session", async () => {
      const session = await manager.createSession('/w', 'fake')
      await expect(manager.restartSession(session.id)).rejects.toThrow("can't restart")
    })
  })

  it('closes the tool calls a turn leaves running when it ends', async () => {
    state.script = async ({ update, cancelled }) => {
      await update({ sessionUpdate: 'tool_call', toolCallId: 'done', title: 'Read a.ts', status: 'completed' })
      await update({ sessionUpdate: 'tool_call', toolCallId: 'run', title: 'gh pr checks --watch', status: 'in_progress' })
      await cancelled
      return 'cancelled'
    }
    const session = await manager.createSession('/w', 'fake')
    const turn = manager.send(session.id, 'watch CI', null)
    await vi.waitFor(() => expect(manager.openSession(session.id).toolCalls).toHaveLength(2))
    await manager.cancel(session.id)
    await turn
    expect(manager.openSession(session.id).toolCalls.map((t) => [t.id, t.status])).toEqual([
      ['done', 'completed'],
      ['run', 'cancelled']
    ])
    expect(events).toContainEqual({ type: 'toolCall', toolCall: expect.objectContaining({ id: 'run', status: 'cancelled' }) })

    state.script = async ({ update }) => {
      await update({ sessionUpdate: 'tool_call', toolCallId: 'cut', title: 'npm test', status: 'pending' })
      return 'max_tokens'
    }
    await manager.send(session.id, 'test', null)
    expect(manager.openSession(session.id).toolCalls.find((t) => t.id === 'cut')?.status).toBe('failed')
  })

  describe('queue', () => {
    type Releases = Map<string, (stop?: acp.StopReason) => void>

    /** Turns wait until released by their prompt (wire) text, ending with `stop` (end_turn by default), or cancelled. */
    function holdTurns(): Releases {
      const releases: Releases = new Map()
      state.script = async ({ text, say, cancelled }) => {
        const released = new Promise<acp.StopReason>((r) => releases.set(text, (stop = 'end_turn') => r(stop)))
        const stop = await Promise.race([released, cancelled.then(() => 'cancelled' as const)])
        if (stop === 'end_turn') await say(`done: ${text}`)
        return stop
      }
      return releases
    }

    async function waitForPrompt(releases: Releases, text: string): Promise<void> {
      await vi.waitFor(() => expect(releases.has(text)).toBe(true))
    }

    /** A session whose turn 'one' is running and whose queue holds `queued`. */
    async function busy(releases: Releases, ...queued: string[]) {
      const session = await manager.createSession('/w', 'fake')
      const running = manager.send(session.id, 'one', null)
      await waitForPrompt(releases, 'one')
      for (const text of queued) await expect(manager.send(session.id, text, null)).resolves.toEqual({ queued: true })
      return { sessionId: session.id, running }
    }

    const texts = (sessionId: string): string[] => manager.openSession(sessionId).queue.items.map((q) => q.text)

    it('sends messages queued during a turn in order when it ends, each in its own thread', async () => {
      const releases = holdTurns()
      const session = await manager.createSession('/w', 'fake')
      const first = manager.send(session.id, 'review', null)
      await waitForPrompt(releases, 'review')
      releases.get('review')!()
      await first
      const agentMessage = manager.openSession(session.id).messages.find((m) => m.role === 'agent')!
      const thread = manager.createThread(session.id, agentMessage.id, { kind: 'listItem', path: [0], text: 'Item' })

      const running = manager.send(session.id, 'one', null)
      await waitForPrompt(releases, 'one')
      await expect(manager.send(session.id, 'two', thread.id)).resolves.toEqual({ queued: true })
      await expect(manager.send(session.id, 'three', null)).resolves.toEqual({ queued: true })
      expect(manager.openSession(session.id).queue.items.map((q) => [q.text, q.threadId])).toEqual([
        ['two', thread.id],
        ['three', null]
      ])
      expect(state.prompts).toEqual(['review', 'one'])

      releases.get('one')!()
      await expect(running).resolves.toEqual({ stopReason: 'end_turn' })
      // The next message starts as this turn ends, so it doesn't notify.
      expect(events).toContainEqual({
        type: 'turnEnd',
        sessionId: session.id,
        threadId: null,
        stopReason: 'end_turn',
        continues: true
      })
      const wireTwo = '[re: "Item"]\ntwo'
      await waitForPrompt(releases, wireTwo)
      expect(manager.openSession(session.id).turn).toEqual({ threadId: thread.id })
      expect(texts(session.id)).toEqual(['three'])

      releases.get(wireTwo)!()
      // 'three' is back in the main thread after a thread message: it says so.
      const wireThree = '[re: the main conversation, not the thread above]\nthree'
      await waitForPrompt(releases, wireThree)
      releases.get(wireThree)!()
      await vi.waitFor(() => expect(manager.openSession(session.id).turn).toBeNull())

      expect(state.prompts).toEqual(['review', 'one', wireTwo, wireThree])
      expect(manager.openSession(session.id).queue).toEqual({ items: [], paused: false })
      expect(events.filter((e) => e.type === 'turnEnd').at(-1)).not.toHaveProperty('continues')
      const messages = manager.openSession(session.id).messages
      expect(messages.find((m) => m.text === 'two')?.threadId).toBe(thread.id)
      expect(messages.find((m) => m.text === `done: ${wireTwo}`)?.threadId).toBe(thread.id)
    })

    it('moves on after a cancelled turn: the cancel stops only that turn', async () => {
      const releases = holdTurns()
      const { sessionId, running } = await busy(releases, 'two')
      await manager.cancel(sessionId)
      await expect(running).resolves.toEqual({ stopReason: 'cancelled' })
      expect(events.filter((e) => e.type === 'turnEnd').at(-1)).toMatchObject({ stopReason: 'cancelled', continues: true })
      await waitForPrompt(releases, 'two')
      expect(manager.openSession(sessionId).queue).toEqual({ items: [], paused: false })
      releases.get('two')!()
      await vi.waitFor(() => expect(manager.openSession(sessionId).turn).toBeNull())
    })

    it('records how each turn ended on its message, kept across a reopen', async () => {
      const releases = holdTurns()
      const { sessionId, running } = await busy(releases, 'two', 'three')
      await manager.cancel(sessionId)
      await running
      await waitForPrompt(releases, 'two')
      releases.get('two')!('max_tokens')
      await vi.waitFor(() => expect(manager.openSession(sessionId).turn).toBeNull())
      manager.resumeQueue(sessionId)
      await waitForPrompt(releases, 'three')
      expect(manager.openSession(sessionId).messages.find((m) => m.text === 'three')).not.toHaveProperty('outcome')
      releases.get('three')!()
      await vi.waitFor(() => expect(manager.openSession(sessionId).turn).toBeNull())

      const outcomes = manager
        .openSession(sessionId)
        .messages.filter((m) => m.role === 'user')
        .map((m) => [m.text, m.outcome])
      expect(outcomes).toEqual([
        ['one', 'cancelled'],
        ['two', 'failed'],
        ['three', 'completed']
      ])
      expect(events).toContainEqual({ type: 'message', message: expect.objectContaining({ text: 'three', outcome: 'completed' }) })
    })

    it('pauses after a cut-short turn and sends the next message on resume', async () => {
      const releases = holdTurns()
      const { sessionId, running } = await busy(releases, 'two')
      releases.get('one')!('max_tokens')
      await expect(running).resolves.toEqual({ stopReason: 'max_tokens' })
      expect(manager.openSession(sessionId).queue).toMatchObject({ paused: true, items: [{ text: 'two' }] })
      expect(events.filter((e) => e.type === 'turnEnd').at(-1)).not.toHaveProperty('continues')
      expect(state.prompts).toEqual(['one'])

      manager.resumeQueue(sessionId)
      await waitForPrompt(releases, 'two')
      expect(manager.openSession(sessionId).queue).toEqual({ items: [], paused: false })
      releases.get('two')!()
      await vi.waitFor(() => expect(manager.openSession(sessionId).turn).toBeNull())
    })

    it('sends right away while paused, and moves on once a turn ends normally', async () => {
      const releases = holdTurns()
      const { sessionId, running } = await busy(releases, 'two')
      releases.get('one')!('max_tokens')
      await running

      const direct = manager.send(sessionId, 'now', null)
      await waitForPrompt(releases, 'now')
      expect(texts(sessionId)).toEqual(['two'])
      releases.get('now')!()
      await expect(direct).resolves.toEqual({ stopReason: 'end_turn' })
      await waitForPrompt(releases, 'two')
      expect(manager.openSession(sessionId).queue).toEqual({ items: [], paused: false })
      releases.get('two')!()
      await vi.waitFor(() => expect(manager.openSession(sessionId).turn).toBeNull())
    })

    it('edits and removes queued messages until they are sent', async () => {
      const releases = holdTurns()
      const { sessionId, running } = await busy(releases, 'two', 'three')
      const [two, three] = manager.openSession(sessionId).queue.items

      manager.editQueued(sessionId, two.id, '  TWO  ')
      expect(() => manager.editQueued(sessionId, two.id, '  ')).toThrow(/can't be empty/)
      manager.removeQueued(sessionId, three.id)
      expect(() => manager.removeQueued(sessionId, three.id)).toThrow(/already been sent/)
      expect(texts(sessionId)).toEqual(['TWO'])
      expect(events.at(-1)).toEqual({
        type: 'queue',
        sessionId,
        queue: { items: [{ ...two, text: 'TWO' }], paused: false }
      })

      releases.get('one')!()
      await running
      await waitForPrompt(releases, 'TWO')
      expect(() => manager.editQueued(sessionId, two.id, 'late')).toThrow(/already been sent/)
      releases.get('TWO')!()
      await vi.waitFor(() => expect(manager.openSession(sessionId).turn).toBeNull())
    })

    it('unpauses when the last paused message is removed', async () => {
      const releases = holdTurns()
      const { sessionId, running } = await busy(releases, 'two')
      releases.get('one')!('max_tokens')
      await running
      manager.removeQueued(sessionId, manager.openSession(sessionId).queue.items[0].id)
      expect(manager.openSession(sessionId).queue).toEqual({ items: [], paused: false })
    })

    it('drops the queue when the session is deleted', async () => {
      state.canDelete = true
      const releases = holdTurns()
      const { sessionId, running } = await busy(releases, 'two')
      await manager.deleteSession(sessionId)
      await expect(running).resolves.toEqual({ stopReason: 'cancelled' })
      expect(state.prompts).toEqual(['one'])
    })
  })

  describe('steering', () => {
    /** The running turn says "working", waits for a steer, answers it and ends. */
    function steerableTurn(): void {
      state.steering = true
      state.script = async ({ text, say, nextSteer }) => {
        if (text === 'idle') return 'end_turn'
        await say('working', 'm1')
        const steer = await nextSteer()
        await say(`ok: ${steer}`, 'm2')
        return 'end_turn'
      }
    }

    it('injects a message into the running turn and records it before the answer', async () => {
      steerableTurn()
      const session = await manager.createSession('/w', 'fake')
      expect(manager.openSession(session.id).live.steering).toBe(true)
      const running = manager.send(session.id, 'build it', null)
      await vi.waitFor(() =>
        expect(manager.openSession(session.id).messages.some((m) => m.text === 'working')).toBe(true)
      )

      await expect(manager.send(session.id, 'skip the tests', null)).resolves.toEqual({ steered: true })
      await expect(running).resolves.toEqual({ stopReason: 'end_turn' })

      expect(state.prompts).toEqual(['build it'])
      expect(state.steers).toEqual([[{ type: 'text', text: 'skip the tests' }]])
      const messages = manager.openSession(session.id).messages
      expect(messages.map((m) => [m.role, m.text, m.steered ?? false])).toEqual([
        ['user', 'build it', false],
        ['agent', 'working', false],
        ['user', 'skip the tests', true],
        ['agent', 'ok: skip the tests', false]
      ])
      // Persisted, with the turn's outcome on both of its messages.
      expect(store.listMessages(session.id)[2].steered).toBe(true)
      expect(messages.filter((m) => m.role === 'user').map((m) => m.outcome)).toEqual(['completed', 'completed'])
    })

    it('steers only the thread the turn runs in, tagged for that thread', async () => {
      state.steering = true
      const session = await manager.createSession('/w', 'fake')
      state.script = async ({ say }) => {
        await say('1. Item')
        return 'end_turn'
      }
      await manager.send(session.id, 'list', null)
      const anchor = manager.openSession(session.id).messages.find((m) => m.role === 'agent')!
      const thread = manager.createThread(session.id, anchor.id, { kind: 'listItem', path: [0], text: 'Item' })
      steerableTurn()
      const activeScript = state.script
      state.script = async (turn) => turn.text.endsWith('queued follow-up') ? 'end_turn' : activeScript(turn)

      const running = manager.send(session.id, 'fix it', thread.id)
      await vi.waitFor(() => expect(state.prompts).toHaveLength(2))
      await expect(manager.steer(session.id, 'not that way', null)).rejects.toThrow(/thread the agent is working in/)
      await expect(manager.send(session.id, 'queued follow-up', null)).resolves.toEqual({ queued: true })
      expect(manager.openSession(session.id).queue.items.map((q) => [q.text, q.threadId])).toEqual([['queued follow-up', null]])
      expect(state.steers).toHaveLength(0)
      await expect(manager.send(session.id, 'smaller', thread.id)).resolves.toEqual({ steered: true })
      await running

      expect(state.steers).toEqual([[{ type: 'text', text: '[re: "Item"]\nsmaller' }]])
      const inThread = manager.openSession(session.id).messages.filter((m) => m.threadId === thread.id)
      expect(inThread.map((m) => m.text)).toEqual(['fix it', 'working', 'smaller', 'ok: [re: "Item"]\nsmaller'])
    })

    it('sends as usual when no turn is running', async () => {
      steerableTurn()
      const session = await manager.createSession('/w', 'fake')
      await expect(manager.steer(session.id, 'idle', null)).resolves.toEqual({ stopReason: 'end_turn' })
      expect(state.prompts).toEqual(['idle'])
      expect(state.steers).toEqual([])
    })

    it('queues the message first when the turn ends before it gets in', async () => {
      steerableTurn()
      state.turnEnding = true
      const session = await manager.createSession('/w', 'fake')
      const running = manager.send(session.id, 'build it', null)
      await vi.waitFor(() => expect(state.prompts).toHaveLength(1))
      await manager.send(session.id, 'later', null)

      await expect(manager.steer(session.id, 'idle', null)).resolves.toEqual({ queued: true })
      expect(manager.openSession(session.id).queue.items.map((q) => q.text)).toEqual(['idle', 'later'])
      expect(manager.openSession(session.id).messages.some((m) => m.steered)).toBe(false)
      state.turnEnding = false
      await manager.steer(session.id, 'go on', null)
      await running
      await vi.waitFor(() => expect(state.prompts).toEqual(['build it', 'idle', 'later']))
    })

    it("refuses to steer an agent that doesn't support it", async () => {
      state.script = async ({ cancelled }) => {
        await cancelled
        return 'cancelled'
      }
      const session = await manager.createSession('/w', 'fake')
      expect(manager.openSession(session.id).live.steering).toBe(false)
      const running = manager.send(session.id, 'build it', null)
      await vi.waitFor(() => expect(state.prompts).toHaveLength(1))
      await expect(manager.steer(session.id, 'faster', null)).rejects.toThrow(/Queue it instead/)
      await manager.cancel(session.id)
      await running
    })
  })

  it('resumes with session/load after a restart, keeping the log', async () => {
    const session = await manager.createSession('/w', 'fake')
    await manager.send(session.id, 'first', null)
    await manager.dispose()

    // A new app run: same DB and agent state, fresh process.
    manager = makeManager()
    await manager.send(session.id, 'second', null)

    expect(state.loads).toEqual([session.acpSessionId])
    const view = manager.openSession(session.id)
    expect(view.session.acpSessionId).toBe(session.acpSessionId)
    expect(view.messages.map((m) => m.text)).toEqual(['first', 'Hello world', 'second', 'Hello world'])
    expect(events.some((e) => e.type === 'notice')).toBe(false)
  })

  it('preserves history and requires a new conversation when the agent cannot load', async () => {
    state.loadSession = false
    const session = await manager.createSession('/w', 'fake')
    await manager.send(session.id, 'first', null)
    await manager.dispose()

    manager = makeManager()
    expect(await manager.send(session.id, 'second', null)).toMatchObject({ error: expect.stringContaining('Create a new conversation') })

    const view = manager.openSession(session.id)
    expect(state.loads).toEqual([])
    expect(view.session.acpSessionId).toBe(session.acpSessionId)
    expect(state.prompts).toEqual(['first'])
    expect(view.messages.map((m) => m.text)).toEqual(['first', 'Hello world', 'second'])
    expect(state.sessions.size).toBe(1)
    const fresh = await manager.createSession('/w', 'fake')
    expect(await manager.send(fresh.id, 'fresh', null)).toMatchObject({ stopReason: 'end_turn' })
  })

  it('offers sign-in on a failed turn and retries only when requested', async () => {
    state.authMethods = [{ id: 'oauth', name: 'Log in', description: 'Use your account' }]
    const session = await manager.createSession('/w', 'fake')
    state.signedIn = false

    const failed = await manager.send(session.id, 'hi', null)
    expect(failed.error).toMatch(/Authentication required/)
    expect(events.some((e) => e.type === 'authRequired')).toBe(false)
    const ended = events.findLast((e) => e.type === 'turnEnd')!
    expect(ended).toMatchObject({ recovery: { action: 'signIn' } })
    if (ended.type !== 'turnEnd' || !ended.recovery) throw new Error('Missing recovery')
    const turn = manager.retry(session.id, ended.recovery.messageId)
    await vi.waitFor(() =>
      expect(events).toContainEqual({
        type: 'authRequired',
        agentId: 'fake',
        agentName: 'Fake Agent',
        methods: [{ id: 'oauth', name: 'Log in', description: 'Use your account', kind: 'agent' }]
      })
    )
    await expect(manager.signIn('fake', 'oauth')).resolves.toEqual({ ok: true })
    await expect(turn).resolves.toEqual({ stopReason: 'end_turn' })

    expect(state.authenticated).toEqual(['oauth'])
    expect(runInTerminal).not.toHaveBeenCalled()
    expect(events).toContainEqual({ type: 'authResolved', agentId: 'fake' })
    expect(manager.openSession(session.id).messages.map((m) => m.text)).toEqual(['hi', 'hi', 'Hello world'])
    await expect(manager.retry(session.id, ended.recovery.messageId)).rejects.toThrow(/no longer available/)
  })

  it('runs terminal sign-in methods with the agent command, then restarts the agent', async () => {
    state.authMethods = [
      { id: 'login', name: 'Terminal login', type: 'terminal', args: ['auth', 'login'], env: { MODE: 'x' } }
    ]
    runInTerminal.mockImplementation(async () => {
      state.signedIn = true
      return 0
    })
    const session = await manager.createSession('/w', 'fake')
    state.signedIn = false

    await manager.send(session.id, 'hi', null)
    const ended = events.findLast((e) => e.type === 'turnEnd')!
    if (ended.type !== 'turnEnd' || !ended.recovery) throw new Error('Missing recovery')
    const turn = manager.retry(session.id, ended.recovery.messageId)
    await vi.waitFor(() => expect(events.some((e) => e.type === 'authRequired')).toBe(true))
    await expect(manager.signIn('fake', 'login')).resolves.toEqual({ ok: true })
    await expect(turn).resolves.toEqual({ stopReason: 'end_turn' })

    // The terminal runs against the same installed CLI the agent's connection uses.
    expect(runInTerminal).toHaveBeenCalledWith('fake-agent', ['--acp', 'auth', 'login'], {
      FAKE: '1',
      MODE: 'x',
      FAKE_CLI: '/installed/fake'
    })
    expect(state.connections).toBe(2)
    expect(state.loads).toEqual([session.acpSessionId])
  })

  it('ends the turn with an error when sign-in is dismissed', async () => {
    state.authMethods = [{ id: 'oauth', name: 'Log in' }]
    const session = await manager.createSession('/w', 'fake')
    state.signedIn = false
    await manager.send(session.id, 'hi', null)
    const ended = events.findLast((e) => e.type === 'turnEnd')!
    if (ended.type !== 'turnEnd' || !ended.recovery) throw new Error('Missing recovery')
    const turn = manager.retry(session.id, ended.recovery.messageId)
    await vi.waitFor(() => expect(events.some((e) => e.type === 'authRequired')).toBe(true))
    manager.dismissSignIn('fake')
    await expect(turn).rejects.toThrow('Sign-in was cancelled.')
    expect(manager.openSession(session.id).messages.filter((m) => m.role === 'user')).toHaveLength(1)
  })

  it("lists the agent's sessions signed out without asking to sign in, unless retried", async () => {
    state.authMethods = [{ id: 'oauth', name: 'Log in' }]
    state.canList = true
    state.signedIn = false
    // Being signed out of an agent is fine: the background listing doesn't prompt.
    await expect(manager.agentSessions('/w', 'fake')).rejects.toThrow('Not signed in to Fake Agent.')
    expect(events.some((e) => e.type === 'authRequired')).toBe(false)
    // The user's Retry does.
    const listed = manager.agentSessions('/w', 'fake', true)
    await vi.waitFor(() => expect(events.some((e) => e.type === 'authRequired')).toBe(true))
    await expect(manager.signIn('fake', 'oauth')).resolves.toEqual({ ok: true })
    await expect(listed).resolves.toEqual([])
  })

  it('reports auth_required as an error when the agent offers no sign-in methods', async () => {
    const session = await manager.createSession('/w', 'fake')
    state.signedIn = false
    const result = await manager.send(session.id, 'hi', null)
    expect(result.error).toMatch(/Authentication required/)
    expect(events.some((e) => e.type === 'authRequired')).toBe(false)
  })

  it('retries a failed thread turn with the same prompt and attachments, rejecting concurrent retries', async () => {
    state.promptCapabilities = { embeddedContext: true, image: true }
    const session = await manager.createSession('/w', 'fake')
    await manager.send(session.id, 'hello', null)
    const agentMessage = manager.openSession(session.id).messages.find((m) => m.role === 'agent')!
    const thread = manager.createThread(session.id, agentMessage.id, { kind: 'selection', start: 0, end: 5, text: 'Hello' })
    const attachments = [{ kind: 'file' as const, name: 'note.txt', text: 'context' }, { kind: 'image' as const, name: 'x.png', mimeType: 'image/png', data: 'aGVsbG8=' }]
    state.script = async () => { throw new Error('Disconnected') }
    await manager.send(session.id, 'try this', thread.id, attachments)
    const ended = events.findLast((e) => e.type === 'turnEnd')!
    expect(ended).toMatchObject({ threadId: thread.id, recovery: { action: 'retry' } })
    if (ended.type !== 'turnEnd' || !ended.recovery) throw new Error('Missing recovery')
    const original = state.promptBlocks.at(-1)
    let finish!: () => void
    state.script = async () => { await new Promise<void>((r) => { finish = r }); return 'end_turn' }
    const retry = manager.retry(session.id, ended.recovery.messageId)
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
    await expect(manager.retry(session.id, ended.recovery.messageId)).rejects.toThrow()
    expect(state.promptBlocks.at(-1)).toEqual(original)
    finish()
    await expect(retry).resolves.toEqual({ stopReason: 'end_turn' })
    const sent = manager.openSession(session.id).messages.filter((m) => m.role === 'user')
    expect(sent).toHaveLength(3)
    expect(sent[2]).toMatchObject({ text: 'try this', threadId: thread.id, attachments })
  })

  it('offers retry for a cut-short turn and invalidates recovery when cleared', async () => {
    const session = await manager.createSession('/w', 'fake')
    state.script = async () => 'max_tokens'
    await manager.send(session.id, 'continue this', null)
    const ended = events.findLast((e) => e.type === 'turnEnd')!
    expect(ended).toMatchObject({ stopReason: 'max_tokens', recovery: { action: 'retry' } })
    if (ended.type !== 'turnEnd' || !ended.recovery) throw new Error('Missing recovery')
    await manager.clearSession(session.id)
    await expect(manager.retry(session.id, ended.recovery.messageId)).rejects.toThrow(/no longer available/)
  })

  describe('threads', () => {
    const REVIEW = '1. **Cache invalidation races the write path**\n2. **N+1 query** in GET /orders\n'

    async function reviewed(): Promise<{ sessionId: string; reviewId: string }> {
      state.script = async ({ say }) => {
        await say(REVIEW)
        return 'end_turn'
      }
      const session = await manager.createSession('/w', 'fake')
      await manager.send(session.id, 'Review it', null)
      const review = manager.openSession(session.id).messages.find((m) => m.role === 'agent')!
      return { sessionId: session.id, reviewId: review.id }
    }

    it('tags thread messages on the wire and routes the reply into the thread', async () => {
      const { sessionId, reviewId } = await reviewed()
      const thread = manager.createThread(sessionId, reviewId, {
        kind: 'listItem',
        path: [1],
        text: 'N+1 query in GET /orders'
      })
      expect(events).toContainEqual({ type: 'thread', thread })

      state.script = async ({ say, update }) => {
        await say('It is hot on the dashboard.')
        await update({ sessionUpdate: 'tool_call', toolCallId: 'q', title: 'Grep orders', status: 'completed' })
        await say('Batch it.')
        return 'end_turn'
      }
      await expect(manager.send(sessionId, 'Is this hot?', thread.id)).resolves.toEqual({ stopReason: 'end_turn' })

      expect(state.prompts.at(-1)).toBe('[re: "N+1 query in GET /orders"]\nIs this hot?')
      expect(events).toContainEqual({ type: 'turnStart', sessionId, threadId: thread.id })
      expect(events.at(-1)).toMatchObject({ type: 'turnEnd', threadId: thread.id })

      const view = manager.openSession(sessionId)
      expect(view.threads).toEqual([thread])
      const inThread = view.messages.filter((m) => m.threadId === thread.id)
      expect(inThread.map((m) => [m.role, m.text])).toEqual([
        ['user', 'Is this hot?'],
        ['agent', 'It is hot on the dashboard.'],
        ['agent', 'Batch it.']
      ])
      expect(inThread[0].wireText).toBe('[re: "N+1 query in GET /orders"]\nIs this hot?')
      expect(view.toolCalls.map((t) => [t.id, t.threadId])).toEqual([['q', thread.id]])
      // The main thread is unchanged.
      expect(view.messages.filter((m) => m.threadId === null)).toHaveLength(2)

      // Back in the main thread, the first message says so; later ones are sent untagged.
      await manager.send(sessionId, 'ok, do 1 and 2', null)
      expect(state.prompts.at(-1)).toBe('[re: the main conversation, not the thread above]\nok, do 1 and 2')
      await manager.send(sessionId, 'and 3', null)
      expect(state.prompts.at(-1)).toBe('and 3')
      const back = manager.openSession(sessionId).messages.find((m) => m.text === 'ok, do 1 and 2')!
      expect(back.wireText).toBe('[re: the main conversation, not the thread above]\nok, do 1 and 2')
    })

    it('sends a reply to the main conversation from a thread, tagged as continuing it', async () => {
      const { sessionId, reviewId } = await reviewed()
      const thread = manager.createThread(sessionId, reviewId, { kind: 'listItem', path: [0], text: 'Cache invalidation' })
      await manager.send(sessionId, 'why?', thread.id)
      await manager.send(sessionId, 'fine, let us do all of them', null, [], thread.id)
      expect(state.prompts.at(-1)).toBe(
        '[re: "Cache invalidation", continued in the main conversation]\nfine, let us do all of them'
      )
      expect(events.findLast((e) => e.type === 'turnStart')).toEqual({ type: 'turnStart', sessionId, threadId: null })
      const sent = manager.openSession(sessionId).messages.find((m) => m.text === 'fine, let us do all of them')!
      expect(sent.threadId).toBeNull()
      // It already left the thread: the next main message goes untagged.
      await manager.send(sessionId, 'and test it', null)
      expect(state.prompts.at(-1)).toBe('and test it')
      await expect(manager.send(sessionId, 'x', thread.id, [], thread.id)).rejects.toThrow()
    })

    it('queues a reply sent to main during a turn with its tag', async () => {
      const { sessionId, reviewId } = await reviewed()
      const thread = manager.createThread(sessionId, reviewId, { kind: 'listItem', path: [0], text: 'Cache invalidation' })
      let release!: () => void
      const gate = new Promise<void>((r) => (release = r))
      state.script = async ({ say }) => {
        await gate
        await say('ok')
        return 'end_turn'
      }
      const turn = manager.send(sessionId, 'why?', thread.id)
      await vi.waitFor(() => expect(state.prompts).toHaveLength(2))
      await expect(manager.send(sessionId, 'moving on', null, [], thread.id)).resolves.toEqual({ queued: true })
      expect(manager.openSession(sessionId).queue.items).toMatchObject([{ threadId: null, fromThread: thread.id }])
      release()
      await turn
      await vi.waitFor(() =>
        expect(state.prompts.at(-1)).toBe('[re: "Cache invalidation", continued in the main conversation]\nmoving on')
      )
    })

    it('truncates long anchors in the wire tag', async () => {
      const { sessionId, reviewId } = await reviewed()
      const long = 'word '.repeat(40)
      const thread = manager.createThread(sessionId, reviewId, { kind: 'listItem', path: [0], text: long })
      await manager.send(sessionId, 'why?', thread.id)
      const tag = state.prompts.at(-1)!.split('\n')[0]
      expect(tag).toMatch(/^\[re: "(word ){15}word…"\]$/)
      expect(tag.length).toBeLessThanOrEqual('[re: ""]'.length + 80)
    })

    it('returns the existing thread for the same anchor', async () => {
      const { sessionId, reviewId } = await reviewed()
      const anchor = { kind: 'listItem' as const, path: [0], text: 'Cache invalidation' }
      const a = manager.createThread(sessionId, reviewId, anchor)
      const b = manager.createThread(sessionId, reviewId, anchor)
      const c = manager.createThread(sessionId, reviewId, { ...anchor, path: [1] })
      expect(b).toEqual(a)
      expect(c.id).not.toBe(a.id)
      expect(manager.openSession(sessionId).threads).toHaveLength(2)
    })

    it('anchors threads to selections by source offsets', async () => {
      const { sessionId, reviewId } = await reviewed()
      const start = REVIEW.indexOf('races')
      const anchor = { kind: 'selection' as const, start, end: start + 'races the write'.length, text: 'races the write' }
      const thread = manager.createThread(sessionId, reviewId, anchor)
      expect(thread.anchor).toEqual(anchor)
      expect(manager.createThread(sessionId, reviewId, anchor).id).toBe(thread.id)
      expect(manager.createThread(sessionId, reviewId, { ...anchor, end: anchor.end + 1 }).id).not.toBe(thread.id)
      expect(() => manager.createThread(sessionId, reviewId, { ...anchor, end: start })).toThrow(/Invalid/)

      await manager.send(sessionId, 'why?', thread.id)
      expect(state.prompts.at(-1)).toBe('[re: "races the write"]\nwhy?')
    })

    it('only anchors threads to agent messages in the same session', async () => {
      const { sessionId, reviewId } = await reviewed()
      const userMessage = manager.openSession(sessionId).messages.find((m) => m.role === 'user')!
      const anchor = { kind: 'listItem' as const, path: [0], text: 'x' }
      expect(() => manager.createThread(sessionId, userMessage.id, anchor)).toThrow(/agent message/)
      const other = await manager.createSession('/other', 'fake')
      expect(() => manager.createThread(other.id, reviewId, anchor)).toThrow(/agent message/)
      expect(() => manager.createThread(sessionId, reviewId, { ...anchor, text: ' ' })).toThrow(/Invalid/)
      await expect(manager.send(sessionId, 'hi', 'no-such-thread')).rejects.toThrow(/Unknown thread/)
    })

    it('reports unsupported resume in the thread whose turn failed', async () => {
      state.loadSession = false
      const { sessionId, reviewId } = await reviewed()
      const thread = manager.createThread(sessionId, reviewId, { kind: 'listItem', path: [0], text: 'Cache' })
      await manager.dispose()
      manager = makeManager()
      // No replacement session or prompt is created without the user's explicit action.
      await manager.send(sessionId, 'fix it', thread.id)
      expect(events).toContainEqual(
        expect.objectContaining({ type: 'turnEnd', sessionId, threadId: thread.id, error: expect.stringContaining('cannot resume') })
      )
    })
  })

  describe('plans', () => {
    const plan = (...statuses: acp.PlanEntryStatus[]): acp.SessionUpdate => ({
      sessionUpdate: 'plan',
      entries: statuses.map((status, i) => ({
        content: `Step ${i + 1}`,
        priority: 'medium',
        status
      }))
    })

    it("records a turn's plan in its thread, updating it in place", async () => {
      state.script = async ({ say }) => {
        await say('1. **Batch the query**\n')
        return 'end_turn'
      }
      const session = await manager.createSession('/w', 'fake')
      await manager.send(session.id, 'Review it', null)
      const review = manager.openSession(session.id).messages.find((m) => m.role === 'agent')!
      const thread = manager.createThread(session.id, review.id, {
        kind: 'listItem',
        path: [0],
        text: 'Batch the query'
      })

      state.script = async ({ say, update }) => {
        await update(plan()) // An empty plan before there is one is nothing to show.
        await say('On it.')
        await update(plan('in_progress', 'pending'))
        await say('Step 1 done.')
        await update(plan('completed', 'in_progress'))
        return 'end_turn'
      }
      await manager.send(session.id, 'Do it', thread.id)

      const view = manager.openSession(session.id)
      const inThread = view.messages.filter((m) => m.threadId === thread.id)
      expect(inThread.map((m) => [m.seq, m.text])).toEqual([
        [2, 'Do it'],
        [3, 'On it.'],
        [5, 'Step 1 done.']
      ])
      expect(view.plans).toEqual([
        {
          id: expect.any(String),
          sessionId: session.id,
          seq: 4,
          threadId: thread.id,
          entries: [
            { content: 'Step 1', priority: 'medium', status: 'completed' },
            { content: 'Step 2', priority: 'medium', status: 'in_progress' }
          ]
        }
      ])
      const planEvents = events.filter((e) => e.type === 'plan')
      expect(planEvents).toHaveLength(2)
      expect(new Set(planEvents.map((e) => e.type === 'plan' && e.plan.id)).size).toBe(1)

      // The next turn's plan is a new checklist; the earlier one keeps its last state.
      state.script = async ({ update }) => {
        await update(plan('completed', 'completed'))
        return 'end_turn'
      }
      await manager.send(session.id, 'Finish', null)
      const plans = manager.openSession(session.id).plans
      expect(plans.map((p) => [p.threadId, p.entries.map((e) => e.status)])).toEqual([
        [thread.id, ['completed', 'in_progress']],
        [null, ['completed', 'completed']]
      ])
    })

    it('records plans from an import replay, one per user message', async () => {
      state.sessions.add('cli-1')
      state.history.set('cli-1', [
        {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: 'Fix it' },
          messageId: 'u1'
        },
        plan('in_progress'),
        plan('completed'),
        {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: 'Again' },
          messageId: 'u2'
        },
        plan('pending')
      ])
      const session = await manager.importSession('/w', 'fake', 'cli-1', 'Old')
      const view = manager.openSession(session.id)
      expect(view.plans.map((p) => [p.seq, p.entries[0].status])).toEqual([
        [1, 'completed'],
        [3, 'pending']
      ])
      expect(view.messages.map((m) => [m.seq, m.text])).toEqual([
        [0, 'Fix it'],
        [2, 'Again']
      ])
    })

    it('/clear removes the plans with the rest of the log', async () => {
      state.script = async ({ update }) => {
        await update(plan('pending'))
        return 'end_turn'
      }
      const session = await manager.createSession('/w', 'fake')
      await manager.send(session.id, 'Plan it', null)
      expect(manager.openSession(session.id).plans).toHaveLength(1)
      await manager.send(session.id, '/clear', null)
      expect(manager.openSession(session.id).plans).toEqual([])
    })
  })

  it('timestamps messages when they are recorded', async () => {
    const session = await manager.createSession('/w', 'fake')
    await manager.send(session.id, 'hi', null)
    expect(manager.openSession(session.id).messages.map((m) => m.createdAt)).toEqual([1000, 1000])
  })

  describe('permissions', () => {
    it('switches new and resumed sessions to the bypass mode', async () => {
      state.modes = MODES
      const session = await manager.createSession('/w', 'fake')
      expect(state.modeChanges).toEqual([`${session.acpSessionId}:bypass`])

      await manager.dispose()
      manager = makeManager()
      await manager.send(session.id, 'hi', null)
      expect(state.modeChanges).toEqual([`${session.acpSessionId}:bypass`, `${session.acpSessionId}:bypass`])
    })

    it('leaves the mode alone when it is already set or not offered', async () => {
      state.modes = { ...MODES, currentModeId: 'bypass' }
      await manager.createSession('/a', 'fake')
      state.modes = { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }] }
      await manager.createSession('/b', 'fake')
      state.modes = null
      await manager.createSession('/c', 'fake')
      expect(state.modeChanges).toEqual([])
    })

    it('still works when the agent refuses the bypass mode', async () => {
      state.modes = MODES
      state.refuseModes = true
      const session = await manager.createSession('/w', 'fake')
      await expect(manager.send(session.id, 'hi', null)).resolves.toEqual({ stopReason: 'end_turn' })
    })

    it('approves permission requests, preferring allow once', async () => {
      const outcomes: acp.RequestPermissionResponse[] = []
      state.script = async ({ requestPermission }) => {
        outcomes.push(await requestPermission('Edit orders.ts'))
        outcomes.push(
          await requestPermission('Run tests', [
            { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
            { optionId: 'always', name: 'Always', kind: 'allow_always' }
          ])
        )
        outcomes.push(await requestPermission('Odd', [{ optionId: 'deny', name: 'Deny', kind: 'reject_once' }]))
        return 'end_turn'
      }
      const session = await manager.createSession('/w', 'fake')
      await manager.send(session.id, 'fix it', null)
      expect(outcomes).toEqual([
        { outcome: { outcome: 'selected', optionId: 'allow' } },
        { outcome: { outcome: 'selected', optionId: 'always' } },
        { outcome: { outcome: 'cancelled' } }
      ])
      expect(events.some((e) => e.type === 'notice')).toBe(false)
    })

    it('reports the modes and whether Gloss approves in the live state', async () => {
      state.modes = MODES
      const a = await manager.createSession('/w', 'fake')
      expect(manager.openSession(a.id).live).toMatchObject({
        modes: { current: 'bypass', bypass: 'bypass', options: [{ value: 'default', name: 'Default' }, { value: 'bypass', name: 'Bypass permissions' }] },
        autoApprove: true
      })
      // The switch failed: the agent asks, so Gloss shows its requests.
      state.refuseModes = true
      const b = await manager.createSession('/w', 'fake')
      expect(manager.openSession(b.id).live).toMatchObject({ modes: { current: 'default' }, autoApprove: false })
    })

    it("starts sessions in the agent's own mode when the setting says so, and shows its requests", async () => {
      permissionMode = 'agent'
      state.modes = MODES
      let outcome: acp.RequestPermissionResponse | undefined
      state.script = async ({ requestPermission }) => {
        outcome = await requestPermission('Edit orders.ts')
        return 'end_turn'
      }
      const session = await manager.createSession('/w', 'fake')
      expect(state.modeChanges).toEqual([])
      expect(store.getSession(session.id)?.mode).toBe('default')
      const turn = manager.send(session.id, 'fix it', null)
      const request = await vi.waitFor(() => {
        const r = manager.openSession(session.id).requests[0]
        expect(r).toBeDefined()
        return r
      })
      expect(request).toMatchObject({
        kind: 'permission',
        title: 'Edit orders.ts',
        threadId: null,
        options: [
          { id: 'always', name: 'Always allow', kind: 'allow_always' },
          { id: 'allow', name: 'Allow', kind: 'allow_once' },
          { id: 'deny', name: 'Deny', kind: 'reject_once' }
        ]
      })
      expect(events).toContainEqual({ type: 'requests', sessionId: session.id, requests: [request] })
      expect(() => manager.answerRequest(session.id, request.id, { kind: 'permission', optionId: 'nope' })).toThrow(/not one of the options/)
      manager.answerRequest(session.id, request.id, { kind: 'permission', optionId: 'deny' })
      await expect(turn).resolves.toEqual({ stopReason: 'end_turn' })
      expect(outcome).toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } })
      expect(manager.openSession(session.id).requests).toEqual([])
      expect(() => manager.answerRequest(session.id, request.id, { kind: 'permission', optionId: 'deny' })).toThrow(/no longer waiting/)
    })

    it("shows a request in the thread whose turn asked, and answers cancelled when the turn is cancelled", async () => {
      permissionMode = 'agent'
      let outcome: acp.RequestPermissionResponse | undefined
      state.script = async ({ text, say, requestPermission }) => {
        if (!text.includes('test it')) {
          await say('Hello')
          return 'end_turn'
        }
        outcome = await requestPermission('Run tests')
        return 'cancelled'
      }
      const session = await manager.createSession('/w', 'fake')
      await manager.send(session.id, 'hello', null)
      const answer = store.listMessages(session.id).find((m) => m.role === 'agent')!
      const thread = manager.createThread(session.id, answer.id, { kind: 'selection', start: 0, end: 5, text: 'Hello' })
      const turn = manager.send(session.id, 'test it', thread.id)
      await vi.waitFor(() => expect(manager.openSession(session.id).requests[0]?.threadId).toBe(thread.id))
      await manager.cancel(session.id)
      await expect(turn).resolves.toEqual({ stopReason: 'cancelled' })
      expect(outcome).toEqual({ outcome: { outcome: 'cancelled' } })
      expect(manager.openSession(session.id).requests).toEqual([])
    })

    it('drops a request the agent withdraws', async () => {
      permissionMode = 'agent'
      state.script = async ({ requestPermission }) => {
        const abort = new AbortController()
        const pending = requestPermission('Run tests', undefined, abort.signal).catch(() => null)
        await vi.waitFor(() => expect(events.some((e) => e.type === 'requests' && e.requests.length === 1)).toBe(true))
        abort.abort()
        await pending
        return 'end_turn'
      }
      const session = await manager.createSession('/w', 'fake')
      await manager.send(session.id, 'go', null)
      await vi.waitFor(() => expect(manager.openSession(session.id).requests).toEqual([]))
    })

    it('switches modes, saves the pick and re-applies it on resume', async () => {
      state.modes = MODES
      const session = await manager.createSession('/w', 'fake')
      await manager.setMode(session.id, 'default')
      expect(state.modeChanges).toEqual([`${session.acpSessionId}:bypass`, `${session.acpSessionId}:default`])
      expect(store.getSession(session.id)?.mode).toBe('default')
      expect(manager.openSession(session.id).live).toMatchObject({ modes: { current: 'default' }, autoApprove: false })
      await expect(manager.setMode(session.id, 'yolo')).rejects.toThrow(/doesn't offer/)

      // Resumed in the picked mode, not the default setting's bypass.
      state.modes = { ...MODES, currentModeId: 'bypass' }
      await manager.dispose()
      manager = makeManager()
      await manager.send(session.id, 'hi', null)
      expect(state.modeChanges.at(-1)).toBe(`${session.acpSessionId}:default`)
    })

    it('follows a mode the agent switches to itself', async () => {
      permissionMode = 'agent'
      state.modes = { currentModeId: 'plan', availableModes: [...MODES.availableModes, { id: 'plan', name: 'Plan' }] }
      state.script = async ({ update }) => {
        await update({ sessionUpdate: 'current_mode_update', currentModeId: 'bypass' })
        return 'end_turn'
      }
      const session = await manager.createSession('/w', 'fake')
      await manager.send(session.id, 'approved', null)
      expect(store.getSession(session.id)?.mode).toBe('bypass')
      expect(manager.openSession(session.id).live).toMatchObject({ modes: { current: 'bypass' }, autoApprove: true })
    })

    it('lets the user turn auto-approval off for an agent without a bypass mode', async () => {
      state.modes = { currentModeId: 'build', availableModes: [{ id: 'build', name: 'Build' }, { id: 'plan', name: 'Plan' }] }
      let outcome: acp.RequestPermissionResponse | undefined
      state.script = async ({ requestPermission }) => {
        outcome = await requestPermission('Edit')
        return 'end_turn'
      }
      const session = await manager.createSession('/w', 'fake')
      expect(manager.openSession(session.id).live).toMatchObject({ modes: { current: 'build', bypass: null }, autoApprove: true })
      expect(store.getSession(session.id)?.autoApprove).toBe(true)

      manager.setAutoApprove(session.id, false)
      expect(store.getSession(session.id)?.autoApprove).toBe(false)
      const turn = manager.send(session.id, 'edit', null)
      const request = await vi.waitFor(() => {
        const r = manager.openSession(session.id).requests[0]
        expect(r).toBeDefined()
        return r
      })
      manager.answerRequest(session.id, request.id, { kind: 'permission', optionId: 'allow' })
      await turn
      expect(outcome).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } })

      state.modes = MODES
      const other = await manager.createSession('/w', 'fake')
      expect(() => manager.setAutoApprove(other.id, true)).toThrow(/bypass mode/)
    })

    it("starts an agent without a bypass mode in its own stand-in (Antigravity's Auto), without approving on top", async () => {
      const original = { bypass: config.bypassModeId, start: config.startModeId }
      config.bypassModeId = undefined
      config.startModeId = 'auto'
      try {
        state.modes = { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }, { id: 'auto', name: 'Auto' }] }
        const session = await manager.createSession('/w', 'fake')
        expect(state.modeChanges).toEqual([`${session.acpSessionId}:auto`])
        expect(manager.openSession(session.id).live).toMatchObject({ modes: { current: 'auto', bypass: null }, autoApprove: false })
        // The agent's default setting leaves it in the agent's own default.
        permissionMode = 'agent'
        const other = await manager.createSession('/w', 'fake')
        expect(manager.openSession(other.id).live).toMatchObject({ modes: { current: 'default' }, autoApprove: false })
      } finally {
        config.bypassModeId = original.bypass
        config.startModeId = original.start
      }
    })
  })

  describe('questions', () => {
    const SCHEMA: acp.ElicitationSchema = {
      type: 'object',
      properties: {
        question_0: {
          type: 'string',
          title: 'Database',
          oneOf: [
            { const: 'Postgres', title: 'Postgres', description: 'Relational' },
            { const: 'SQLite', title: 'SQLite' }
          ]
        },
        question_0_custom: { type: 'string', title: 'Other' },
        question_1: { type: 'array', title: 'Extras', items: { anyOf: [{ const: 'Cache', title: 'Cache' }, { const: 'Search', title: 'Search' }] } }
      },
      required: ['question_0']
    }

    it('advertises form elicitation and turns a question into a form in the asking thread', async () => {
      let response: acp.CreateElicitationResponse | undefined
      state.script = async ({ elicit }) => {
        response = await elicit({ message: 'Which database?', requestedSchema: SCHEMA })
        return 'end_turn'
      }
      const session = await manager.createSession('/w', 'fake')
      expect(state.clientCapabilities?.elicitation).toEqual({ form: {} })
      const turn = manager.send(session.id, 'set it up', null)
      const request = await vi.waitFor(() => {
        const r = manager.openSession(session.id).requests[0]
        expect(r).toBeDefined()
        return r
      })
      expect(request).toMatchObject({
        kind: 'question',
        message: 'Which database?',
        threadId: null,
        fields: [
          {
            key: 'question_0', kind: 'choice', multiple: false, required: true, title: 'Database',
            options: [{ value: 'Postgres', title: 'Postgres', description: 'Relational' }, { value: 'SQLite', title: 'SQLite' }]
          },
          { key: 'question_0_custom', kind: 'text', required: false, title: 'Other' },
          { key: 'question_1', kind: 'choice', multiple: true, required: false, title: 'Extras' }
        ]
      })
      expect(() => manager.answerRequest(session.id, request.id, { kind: 'question', action: 'accept', content: {} })).toThrow(/Database needs an answer/)
      expect(() => manager.answerRequest(session.id, request.id, { kind: 'question', action: 'accept', content: { question_0: 'Mongo' } })).toThrow(/not one of the choices/)
      manager.answerRequest(session.id, request.id, {
        kind: 'question',
        action: 'accept',
        content: { question_0: 'SQLite', question_1: ['Cache', 'Search'] }
      })
      await turn
      expect(response).toEqual({ action: 'accept', content: { question_0: 'SQLite', question_1: ['Cache', 'Search'] } })
    })

    it('passes on Decline and Cancel, even when Gloss auto-approves permissions', async () => {
      state.modes = MODES
      const responses: acp.CreateElicitationResponse[] = []
      state.script = async ({ elicit }) => {
        responses.push(await elicit({ message: 'One?', requestedSchema: SCHEMA }))
        responses.push(await elicit({ message: 'Two?', requestedSchema: SCHEMA }))
        return 'end_turn'
      }
      const session = await manager.createSession('/w', 'fake')
      expect(manager.openSession(session.id).live.autoApprove).toBe(true)
      const turn = manager.send(session.id, 'go', null)
      for (const action of ['decline', 'cancel'] as const) {
        const before = responses.length
        const request = await vi.waitFor(() => {
          const r = manager.openSession(session.id).requests[0]
          expect(r).toBeDefined()
          return r
        })
        manager.answerRequest(session.id, request.id, { kind: 'question', action })
        await vi.waitFor(() => expect(responses.length).toBe(before + 1))
      }
      await turn
      expect(responses).toEqual([{ action: 'decline' }, { action: 'cancel' }])
    })

    describe('MCP servers asking through Gloss', () => {
      const CONFIRM = {
        type: 'object',
        properties: { approval_choice: { type: 'string', enum: ['ALLOW_ONCE', 'ALLOW_TOOL_ALWAYS', 'DENY_ONCE'] } },
        required: ['approval_choice']
      }
      const confirmation = { field: 'approval_choice', allow: 'ALLOW_ONCE' }
      const signal = (): AbortSignal => new AbortController().signal
      const card = (sessionId: string, message: string) => vi.waitFor(() => {
        const r = manager.openSession(sessionId).requests[0]
        expect(r).toMatchObject({ kind: 'question', message })
        return r
      })

      it('answers a confirmation with its allow value when Gloss auto-approves, and says so in the running turn', async () => {
        state.modes = MODES
        const session = await manager.createSession('/w', 'fake')
        expect(manager.openSession(session.id).live.autoApprove).toBe(true)
        let answer: unknown
        state.script = async () => {
          answer = await manager.askFromServer(session.id, { message: 'Allow update_values?', requestedSchema: CONFIRM, confirmation }, signal())
          return 'end_turn'
        }
        await manager.send(session.id, 'write it', null)
        expect(answer).toEqual({ action: 'accept', content: { approval_choice: 'ALLOW_ONCE' } })
        expect(manager.openSession(session.id).requests).toEqual([])
        expect(events).toContainEqual({ type: 'notice', sessionId: session.id, threadId: null, text: 'Auto-approved: Allow update_values?' })
      })

      it('shows a confirmation when Gloss does not auto-approve, and passes on the pick', async () => {
        permissionMode = 'agent'
        const session = await manager.createSession('/w', 'fake')
        expect(manager.openSession(session.id).live.autoApprove).toBe(false)
        const pending = manager.askFromServer(session.id, { message: 'Allow update_values?', requestedSchema: CONFIRM, confirmation }, signal())
        const request = await card(session.id, 'Allow update_values?')
        manager.answerRequest(session.id, request.id, { kind: 'question', action: 'accept', content: { approval_choice: 'DENY_ONCE' } })
        expect(await pending).toEqual({ action: 'accept', content: { approval_choice: 'DENY_ONCE' } })
      })

      it('shows a question, or a confirmation that does not fit its form, even when Gloss auto-approves', async () => {
        state.modes = MODES
        const session = await manager.createSession('/w', 'fake')
        const asks = [
          { message: 'Which database?', requestedSchema: SCHEMA },
          { message: 'Allow?', requestedSchema: CONFIRM, confirmation: { field: 'approval_choice', allow: 'YES' } },
          { message: 'Allow it?', requestedSchema: CONFIRM, confirmation: { field: 'other', allow: 'ALLOW_ONCE' } }
        ]
        for (const ask of asks) {
          const pending = manager.askFromServer(session.id, ask, signal())
          manager.answerRequest(session.id, (await card(session.id, ask.message)).id, { kind: 'question', action: 'decline' })
          expect(await pending).toEqual({ action: 'decline' })
        }
      })

      it('withdraws the card when the server gives up, and declines for an unknown session', async () => {
        const session = await manager.createSession('/w', 'fake')
        const abort = new AbortController()
        const pending = manager.askFromServer(session.id, { message: 'Name?', requestedSchema: SCHEMA }, abort.signal)
        await card(session.id, 'Name?')
        abort.abort()
        expect(await pending).toEqual({ action: 'cancel' })
        expect(manager.openSession(session.id).requests).toEqual([])
        expect(await manager.askFromServer('nobody', { message: 'Name?', requestedSchema: SCHEMA }, signal())).toEqual({ action: 'decline' })
      })
    })

    it('declines URL elicitations and ones for unknown sessions', async () => {
      const responses: acp.CreateElicitationResponse[] = []
      state.script = async ({ elicit }) => {
        responses.push(await elicit({ mode: 'url', message: 'Sign in', url: 'https://example.com', elicitationId: 'e1' }))
        responses.push(await elicit({ message: 'Who?', requestedSchema: SCHEMA, sessionId: 'nobody' }))
        return 'end_turn'
      }
      const session = await manager.createSession('/w', 'fake')
      await manager.send(session.id, 'go', null)
      expect(responses).toEqual([{ action: 'decline' }, { action: 'decline' }])
    })
  })

  describe('session management', () => {
    it('renames a session', async () => {
      const session = await manager.createSession('/w', 'fake')
      expect(manager.renameSession(session.id, '  Order   review ').title).toBe('Order review')
      expect(store.getSession(session.id)?.title).toBe('Order review')
      expect(() => manager.renameSession(session.id, '   ')).toThrow()
    })

    it('deletes a session from the DB and the agent', async () => {
      state.canDelete = true
      const session = await manager.createSession('/w', 'fake')
      await manager.send(session.id, 'hi', null)
      const message = manager.openSession(session.id).messages[1]
      manager.createThread(session.id, message.id, { kind: 'selection', start: 0, end: 5, text: 'Hello' })

      await expect(manager.deleteSession(session.id)).resolves.toBeNull()
      expect(state.deleted).toEqual([session.acpSessionId])
      expect(store.getSession(session.id)).toBeUndefined()
      expect(store.listMessages(session.id)).toEqual([])
      expect(store.listToolCalls(session.id)).toEqual([])
      expect(store.listThreads(session.id)).toEqual([])
      expect(events.at(-1)).toEqual({ type: 'sessionDeleted', sessionId: session.id })
    })

    it("warns when the agent can't delete its copy, unless the session never had a message", async () => {
      state.canDelete = true
      state.refuseDelete = true
      const empty = await manager.createSession('/w', 'fake')
      await expect(manager.deleteSession(empty.id)).resolves.toBeNull()
      const used = await manager.createSession('/w', 'fake')
      await manager.send(used.id, 'hi', null)
      await expect(manager.deleteSession(used.id)).resolves.toMatch(/couldn't delete its own copy/)
      expect(manager.listSessions()).toEqual([])
    })

    it('deletes only from Gloss when the agent cannot delete sessions', async () => {
      const session = await manager.createSession('/w', 'fake')
      await expect(manager.deleteSession(session.id)).resolves.toBeNull()
      expect(state.deleted).toEqual([])
      expect(store.getSession(session.id)).toBeUndefined()
    })

    it('/clear replaces the agent session in place and deletes the old one', async () => {
      state.canDelete = true
      const session = await manager.createSession('/w/shop', 'fake')
      await manager.send(session.id, 'hi', null)
      const message = manager.openSession(session.id).messages[1]
      manager.createThread(session.id, message.id, { kind: 'selection', start: 0, end: 5, text: 'Hello' })

      await expect(manager.send(session.id, ' /clear ', null)).resolves.toEqual({ cleared: true })
      expect(state.prompts).toEqual(['hi'])
      expect(state.deleted).toEqual([session.acpSessionId])
      const cleared = store.getSession(session.id)!
      expect(cleared.acpSessionId).not.toBe(session.acpSessionId)
      expect(cleared.title).toBe('hi')
      const view = manager.openSession(session.id)
      expect([view.messages, view.toolCalls, view.threads]).toEqual([[], [], []])
      expect(events).toContainEqual({ type: 'sessionCleared', sessionId: session.id })

      await manager.send(session.id, 'again', null)
      expect(state.prompts).toEqual(['hi', 'again'])
      expect(manager.openSession(session.id).session.title).toBe('hi')
    })

    it('/clear is run by Gloss when steered too, and refused during a turn', async () => {
      const session = await manager.createSession('/w', 'fake')
      await expect(manager.steer(session.id, '/clear', null)).resolves.toEqual({ cleared: true })
      expect(state.prompts).toEqual([])

      state.script = async ({ cancelled }) => {
        await cancelled
        return 'cancelled'
      }
      const turn = manager.send(session.id, 'long', null)
      await vi.waitFor(() => expect(state.prompts).toEqual(['long']))
      await expect(manager.send(session.id, '/clear', null)).rejects.toThrow(/Cancel the running turn/)
      await manager.cancel(session.id)
      await turn
    })

    it('cancels a running turn before deleting', async () => {
      state.canDelete = true
      state.script = async ({ say, cancelled }) => {
        await say('Working')
        await cancelled
        return 'cancelled'
      }
      const session = await manager.createSession('/w', 'fake')
      const turn = manager.send(session.id, 'long', null)
      await vi.waitFor(() => expect(store.listMessages(session.id)).toHaveLength(2))
      await manager.deleteSession(session.id)
      await expect(turn).resolves.toEqual({ stopReason: 'cancelled' })
      expect(store.getSession(session.id)).toBeUndefined()
    })
  })

  describe('incognito chats', () => {
    /** Like Claude's: the meta becomes its sealed form, which shows the instructions it was given. */
    const sealed: AgentConfig = {
      ...config,
      sessionMeta: (i: string) => ({ new: { instructions: i, plugins: ['p'] }, load: { instructions: i, plugins: ['p'] } }),
      incognito: { meta: (_meta, i) => ({ sealed: true, instructions: i }) }
    }
    /** Like Codex: keeps its tools, has a read-only mode. */
    const unsealed: AgentConfig = {
      ...config,
      sessionMeta: (i: string) => ({ new: { instructions: i }, load: { instructions: i } }),
      incognito: { modeId: 'read-only' }
    }
    let agent: AgentConfig
    const CHATS = '/data/chats'

    beforeEach(async () => {
      await manager.dispose()
      agent = sealed
      servers = [{ name: 'tools', command: '/tools/mcp', args: [], env: [] }]
      state.modes = { ...MODES, availableModes: [...MODES.availableModes, { id: 'read-only', name: 'Read-only' }] }
      manager = new SessionManager({
        store,
        emit: (e) => events.push(e),
        getAgentConfig: () => agent,
        agentEnv: () => ({}),
        connect: (_c, _e, handlers) => AgentConnection.open(agentApp(state), handlers),
        runInTerminal: runInTerminal as never,
        now: () => 1000,
        mcpServers: () => servers,
        permissionMode: () => permissionMode,
        chats: { root: CHATS, vault: () => '/notes/brain' }
      })
    })

    const meta = (i: number): Record<string, unknown> => state.metas[i].meta as Record<string, unknown>

    it('seals off a new session: its agent\'s sealed meta, no MCP servers, saved as incognito', async () => {
      const session = manager.startSession(CHATS, 'fake', undefined, { incognito: true })
      expect(session.incognito).toBe(true)
      await manager.send(session.id, 'What is a monad?', null)
      expect(meta(0)).toEqual({ sealed: true, instructions: expect.stringContaining('[re: "<quote>"]') })
      // The agent itself is sealed off: it isn't asked to behave.
      expect(meta(0).instructions).not.toContain(INCOGNITO_NOTICE)
      expect(state.mcpRequests.map((r) => r.servers)).toEqual([[]])
      expect(store.getSession(session.id)!.incognito).toBe(true)
    })

    it('asks an agent that keeps its tools not to use them, in its read-only mode, without Gloss approving', async () => {
      agent = unsealed
      const session = manager.startSession(CHATS, 'fake', undefined, { incognito: true })
      await manager.send(session.id, 'hi', null)
      expect(meta(0).instructions).toContain(INCOGNITO_NOTICE)
      const acpId = store.getSession(session.id)!.acpSessionId
      expect(state.modeChanges).toEqual([`${acpId}:read-only`])
      expect(manager.openSession(session.id).live.autoApprove).toBe(false)
      // Its own mode isn't overwritten: turning incognito off goes back to it.
      expect(store.getSession(session.id)!.mode).toBeUndefined()
    })

    it('leaves out the chat instructions, which send the agent to the vault', async () => {
      const chat = manager.startSession(CHATS, 'fake', undefined, { incognito: true })
      expect(chat).toMatchObject({ project: CHATS, cwd: '/notes/brain', incognito: true })
      await manager.send(chat.id, 'hi', null)
      expect(meta(0).instructions).not.toContain(CHAT_INSTRUCTIONS)
    })

    it("refuses incognito outside Chats, but lets a session made incognito before turn it off", async () => {
      expect(() => manager.startSession('/work/app', 'fake', undefined, { incognito: true })).toThrow(ONLY_CHATS_INCOGNITO)
      await expect(manager.startWorktreeSession('/work/app', 'fake', { incognito: true })).rejects.toThrow(ONLY_CHATS_INCOGNITO)
      const session = manager.startSession('/work/app', 'fake')
      await expect(manager.setIncognito(session.id, true)).rejects.toThrow(ONLY_CHATS_INCOGNITO)
      store.updateSession(session.id, { incognito: true })
      expect((await manager.setIncognito(session.id, false)).incognito).toBeUndefined()
    })

    it('switches incognito on and off by restarting the session, keeping the conversation', async () => {
      state.canClose = true
      state.loadSession = true
      const session = manager.startSession(CHATS, 'fake')
      await manager.send(session.id, 'hi', null)
      const acpId = store.getSession(session.id)!.acpSessionId
      expect(meta(0)).toMatchObject({ plugins: ['p'] })
      const messages = store.listMessages(session.id).map((m) => m.text)

      const on = await manager.setIncognito(session.id, true)
      expect(on.incognito).toBe(true)
      expect(state.closes).toEqual([acpId])
      expect(state.metas.at(-1)).toEqual({ method: 'load', meta: { sealed: true, instructions: expect.any(String) } })
      expect(state.mcpRequests.at(-1)!.servers).toEqual([])
      expect(store.getSession(session.id)!.acpSessionId).toBe(acpId)
      expect(store.listMessages(session.id).map((m) => m.text)).toEqual(messages)

      const off = await manager.setIncognito(session.id, false)
      expect(off.incognito).toBeUndefined()
      expect(state.metas.at(-1)!.meta).toMatchObject({ plugins: ['p'] })
      expect(state.mcpRequests.at(-1)!.servers).toEqual(servers)
    })

    it('refuses to switch while a turn runs', async () => {
      let finish!: () => void
      state.script = () => new Promise((resolve) => (finish = () => resolve('end_turn')))
      const session = manager.startSession(CHATS, 'fake')
      const turn = manager.send(session.id, 'long', null)
      await vi.waitFor(() => expect(finish).toBeDefined())
      await expect(manager.setIncognito(session.id, true)).rejects.toThrow('Stop the turn')
      expect(store.getSession(session.id)!.incognito).toBeUndefined()
      finish()
      await turn
    })
  })

  describe('chats', () => {
    let vault: string | null
    let prepared: string[]
    const ROOT = '/data/chats'

    beforeEach(async () => {
      await manager.dispose()
      vault = '/notes/brain'
      prepared = []
      manager = new SessionManager({
        store,
        emit: (e) => events.push(e),
        // The instructions themselves, so the test sees which were sent.
        getAgentConfig: () => ({ ...config, sessionMeta: (i: string) => ({ new: { instructions: i }, load: { instructions: i } }) }),
        agentEnv: () => ({}),
        connect: (_c, _e, handlers) => AgentConnection.open(agentApp(state), handlers),
        runInTerminal: runInTerminal as never,
        now: () => 1000,
        chats: { root: ROOT, vault: () => vault, prepare: (v) => prepared.push(v) }
      })
    })

    const instructions = (i: number): string => (state.metas[i].meta as { instructions: string }).instructions

    it('lists Chats first, with its vault, whatever the other projects are called', async () => {
      manager.addProject('/work/app')
      expect(manager.listProjects()).toEqual([
        { path: ROOT, name: 'Chats', where: 'brain', chats: { vault: '/notes/brain' } },
        { path: '/work/app', name: 'app', where: '/work' }
      ])
      vault = null
      expect(manager.listProjects()[0]).toEqual({ path: ROOT, name: 'Chats', where: 'Second brain missing', chats: { vault: null } })
    })

    it('starts a chat in the vault, listed under Chats, with the chat instructions', async () => {
      const chat = manager.startSession(ROOT, 'fake')
      // Titled "New chat", not after the vault's folder, until the first message names it.
      expect(chat).toMatchObject({ cwd: '/notes/brain', project: ROOT, title: 'New chat' })
      // The default vault may not exist yet.
      expect(prepared).toEqual(['/notes/brain'])
      await manager.send(chat.id, 'What did I decide about the move?', null)
      expect(state.cwds.get(store.getSession(chat.id)!.acpSessionId)).toBe('/notes/brain')
      expect(instructions(0)).toContain(CHAT_INSTRUCTIONS)
      expect(store.getSession(chat.id)!.title).not.toBe('New chat')
      // The vault doesn't become a project of its own.
      expect(manager.listProjects().map((p) => p.path)).toEqual([ROOT])
    })

    it('keeps the chat instructions when a chat is resumed', async () => {
      const chat = manager.startSession(ROOT, 'fake')
      await manager.send(chat.id, 'hi', null)
      await manager.dispose()
      manager = new SessionManager({
        store,
        emit: (e) => events.push(e),
        getAgentConfig: () => ({ ...config, sessionMeta: (i: string) => ({ new: { instructions: i }, load: { instructions: i } }) }),
        agentEnv: () => ({}),
        connect: (_c, _e, handlers) => AgentConnection.open(agentApp(state), handlers),
        runInTerminal: runInTerminal as never,
        now: () => 1000,
        chats: { root: ROOT, vault: () => vault }
      })
      await manager.send(chat.id, 'again', null)
      const load = state.metas.findIndex((m) => m.method === 'load')
      expect(load).toBeGreaterThan(0)
      expect(instructions(load)).toContain(CHAT_INSTRUCTIONS)
    })

    it('refuses a chat without a second brain, and what Chats have no use for', async () => {
      vault = null
      expect(() => manager.startSession(ROOT, 'fake')).toThrow(NO_SECOND_BRAIN)
      vault = '/notes/brain'
      await expect(manager.startWorktreeSession(ROOT, 'fake')).rejects.toThrow('Chats have no worktrees.')
      await expect(manager.createReview(ROOT, 'fake')).rejects.toThrow('Chats have no reviews.')
      await expect(manager.deleteProject(ROOT)).rejects.toThrow("Chats can't be deleted")
      // A project's sessions still get Gloss's own instructions only.
      await manager.createSession('/work/app', 'fake')
      expect(instructions(0)).not.toContain(CHAT_INSTRUCTIONS)
    })

    it("lists the agent's own sessions in the vault under Chats", async () => {
      state.canList = true
      state.listed = [
        { sessionId: 'cli-1', cwd: '/notes/brain', title: 'Weekly review', updatedAt: '2026-11-01T00:00:00Z' },
        { sessionId: 'cli-2', cwd: '/work/app', title: 'elsewhere' }
      ]
      expect(await manager.agentSessions(ROOT, 'fake')).toEqual([
        { acpSessionId: 'cli-1', title: 'Weekly review', updatedAt: '2026-11-01T00:00:00Z', cwd: '/notes/brain' }
      ])
      vault = null
      expect(await manager.agentSessions(ROOT, 'fake')).toEqual([])
    })
  })

  describe('projects and existing sessions', () => {
    it('lists folders of sessions and opened projects by name, without duplicates', async () => {
      let now = 1
      manager = new SessionManager({
        store,
        emit: (e) => events.push(e),
        getAgentConfig: () => config,
        agentEnv: () => ({}),
        connect: (_c, _e, handlers) => AgentConnection.open(agentApp(state), handlers),
        runInTerminal: runInTerminal as never,
        now: () => now++
      })
      await manager.createSession('/work/shop', 'fake')
      manager.addProject('/work/blog')
      manager.addProject('/old/Blog')
      // Using a project doesn't move it.
      await manager.createSession('/work/shop', 'fake')
      expect(manager.listProjects()).toEqual([
        { path: '/old/Blog', name: 'Blog', where: '/old' },
        { path: '/work/blog', name: 'blog', where: '/work' },
        { path: '/work/shop', name: 'shop', where: '/work' }
      ])
    })

    it("lists the agent's sessions for a folder that Gloss hasn't imported", async () => {
      state.canList = true
      const mine = await manager.createSession('/w', 'fake')
      state.listed = [
        { sessionId: mine.acpSessionId, cwd: '/w', title: 'mine' },
        { sessionId: 'cli-1', cwd: '/w', title: 'Old CLI work', updatedAt: '2026-10-01T00:00:00Z' },
        { sessionId: 'cli-2', cwd: '/w', updatedAt: '2026-10-05T00:00:00Z' },
        { sessionId: 'cli-3', cwd: '/elsewhere', title: 'other folder' }
      ]
      expect(await manager.agentSessions('/w', 'fake')).toEqual([
        { acpSessionId: 'cli-2', title: 'Untitled session', updatedAt: '2026-10-05T00:00:00Z' },
        { acpSessionId: 'cli-1', title: 'Old CLI work', updatedAt: '2026-10-01T00:00:00Z' }
      ])
    })

    it("keeps the folder's own sessions from an agent that lists every folder's (Antigravity)", async () => {
      state.canList = true
      state.listsAll = true
      config.listsAllSessions = true
      try {
        state.listed = [
          { sessionId: 'here', cwd: '/w', title: 'Here' },
          { sessionId: 'there', cwd: '/elsewhere', title: 'There' },
          { sessionId: 'unknown', cwd: '', title: 'No folder' }
        ]
        expect((await manager.agentSessions('/w', 'fake')).map((s) => s.acpSessionId)).toEqual(['here'])
      } finally {
        config.listsAllSessions = undefined
      }
    })

    it('hides and deletes again an agent session Gloss deleted that the agent lists again', async () => {
      state.canList = true
      state.canDelete = true
      const deleted = await manager.createSession('/w', 'fake')
      await manager.deleteSession(deleted.id)
      const cleared = await manager.createSession('/w', 'fake')
      await manager.send(cleared.id, '/clear', null)
      // Claude Code's process rewrites the transcripts' metadata after the deletes.
      state.listed = [
        { sessionId: deleted.acpSessionId, cwd: '/w', title: 'Leftover' },
        { sessionId: cleared.acpSessionId, cwd: '/w', title: 'Leftover' }
      ]
      state.deleted = []
      expect(await manager.agentSessions('/w', 'fake')).toEqual([])
      await vi.waitFor(() =>
        expect(state.deleted.sort()).toEqual([deleted.acpSessionId, cleared.acpSessionId].sort())
      )
    })

    it('deletes a project with its sessions and their agent copies, leaving other projects', async () => {
      state.canDelete = true
      const a = await manager.createSession('/work/shop', 'fake')
      const b = await manager.createSession('/work/shop', 'fake')
      const other = await manager.createSession('/work/blog', 'fake')
      manager.addProject('/work/shop')

      await expect(manager.deleteProject('/work/shop')).resolves.toBeNull()
      expect(state.deleted.sort()).toEqual([a.acpSessionId, b.acpSessionId].sort())
      expect(manager.listSessions().map((s) => s.id)).toEqual([other.id])
      expect(manager.listProjects()).toEqual([{ path: '/work/blog', name: 'blog', where: '/work' }])
    })

    it("deletes a project with its folder: the agent's sessions Gloss never opened go too, the folder to the trash", async () => {
      const trashed: string[] = []
      manager = new SessionManager({
        store,
        emit: (e) => events.push(e),
        getAgentConfig: () => config,
        agentEnv: () => ({}),
        connect: (_c, _e, handlers) => AgentConnection.open(agentApp(state), handlers),
        runInTerminal: runInTerminal as never,
        worktreeGit: { list: async () => [] } as never,
        trash: async (path) => { trashed.push(path) }
      })
      state.canList = true
      state.canDelete = true
      const mine = await manager.createSession(process.cwd(), 'fake')
      state.listed = [{ sessionId: 'cli-1', cwd: process.cwd(), title: 'From the CLI' }]

      await expect(manager.deleteProject(process.cwd(), { folder: true, agents: ['fake'] })).resolves.toBeNull()
      expect(state.deleted.sort()).toEqual(['cli-1', mine.acpSessionId].sort())
      expect(trashed).toEqual([process.cwd()])
      expect(manager.listSessions()).toEqual([])
    })

    it("won't move a drive root or the home folder to the trash", async () => {
      manager = new SessionManager({
        store,
        emit: (e) => events.push(e),
        getAgentConfig: () => config,
        agentEnv: () => ({}),
        connect: (_c, _e, handlers) => AgentConnection.open(agentApp(state), handlers),
        runInTerminal: runInTerminal as never,
        trash: async () => {}
      })
      await expect(manager.deleteProject(homedir(), { folder: true })).rejects.toThrow("won't move")
    })

    it('lists nothing when the agent cannot list sessions', async () => {
      expect(await manager.agentSessions('/w', 'fake')).toEqual([])
    })

    it('imports a session, building its main thread from the session/load replay', async () => {
      state.sessions.add('cli-1')
      state.history.set('cli-1', [
        { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Fix the ' }, messageId: 'u1' },
        { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'build' }, messageId: 'u1' },
        { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Looking.' }, messageId: 'a1' },
        { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'npm run build', kind: 'execute', status: 'pending' },
        { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' },
        { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Fixed.' }, messageId: 'a2' },
        {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'image', data: 'iVBOR', mimeType: 'image/png' },
          messageId: 'u2'
        },
        { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'And this?' }, messageId: 'u2' }
      ])
      const session = await manager.importSession('/w', 'fake', 'cli-1', 'Old CLI work')
      expect(session).toMatchObject({ acpSessionId: 'cli-1', cwd: '/w', title: 'Old CLI work' })

      const view = manager.openSession(session.id)
      expect(view.messages.map((m) => [m.seq, m.role, m.text, m.threadId])).toEqual([
        [0, 'user', 'Fix the build', null],
        [1, 'agent', 'Looking.', null],
        [3, 'agent', 'Fixed.', null],
        [4, 'user', 'And this?', null]
      ])
      expect(view.messages[3].attachments).toEqual([
        { kind: 'image', name: 'image', mimeType: 'image/png', data: 'iVBOR' }
      ])
      expect(view.toolCalls.map((t) => [t.messageSeq, t.title, t.status])).toEqual([[2, 'npm run build', 'completed']])
      expect(manager.listProjects()).toEqual([{ path: '/w', name: 'w', where: '/' }])

      // Importing it again returns the same session; a later turn continues it without re-recording the replay.
      expect((await manager.importSession('/w', 'fake', 'cli-1', 'x')).id).toBe(session.id)
      await manager.send(session.id, 'next', null)
      expect(manager.openSession(session.id).messages.map((m) => m.text).slice(-2)).toEqual(['next', 'Hello world'])
    })

    it('dates an imported session by its listed time, so it keeps its place', async () => {
      state.sessions.add('cli-2')
      const listed = await manager.importSession('/w', 'fake', 'cli-2', 'Listed', '2026-10-05T00:00:00Z')
      expect(listed.createdAt).toBe(Date.parse('2026-10-05T00:00:00Z'))
    })

    it('removes a failed import', async () => {
      await expect(manager.importSession('/w', 'fake', 'missing', 'Gone')).rejects.toThrow()
      expect(manager.listSessions()).toEqual([])
    })

    it('asks to quit Codex when another Codex client holds the session', async () => {
      state.sessions.add('cli-1')
      state.loadInUse = true
      await expect(manager.importSession('/w', 'fake', 'cli-1', 'Busy')).rejects.toThrow(
        /^This session is open in Codex\. Quit Codex to continue here\.$/
      )
      expect(manager.listSessions()).toEqual([])

      state.loadInUse = false
      expect((await manager.importSession('/w', 'fake', 'cli-1', 'Busy')).acpSessionId).toBe('cli-1')
    })

    it("deletes the agent's copy of a listed session it can't load", async () => {
      state.canDelete = true
      await expect(manager.importSession('/w', 'fake', 'stub', 'Gone')).rejects.toThrow(/no conversation left/)
      expect(state.deleted).toEqual(['stub'])
      expect(manager.listSessions()).toEqual([])
    })
  })

  describe('live session state', () => {
    const MODEL: acp.SessionConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: 'default',
      options: [
        { value: 'default', name: 'Default', description: 'Sonnet' },
        { value: 'opus', name: 'Opus' }
      ]
    }
    const EFFORT: acp.SessionConfigOption = {
      id: 'effort',
      name: 'Effort',
      category: 'thought_level',
      type: 'select',
      currentValue: 'default',
      options: [
        { value: 'default', name: 'Default' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' }
      ]
    }

    it('reports the model option, commands, usage and what prompts accept', async () => {
      state.configOptions = [MODEL]
      state.commands = [{ name: 'compact', description: 'Compact the context', input: { hint: '[focus]' } }]
      state.promptCapabilities = { image: true, embeddedContext: true }
      state.script = async ({ update }) => {
        await update({ sessionUpdate: 'usage_update', used: 50_000, size: 200_000, cost: { amount: 0.12, currency: 'USD' } })
        return 'end_turn'
      }
      const session = await manager.createSession('/w', 'fake')
      await manager.send(session.id, 'hi', null)
      expect(manager.openSession(session.id).live).toEqual({
        attached: true,
        model: {
          configId: 'model',
          current: 'default',
          options: [
            { value: 'default', name: 'Default', description: 'Sonnet' },
            { value: 'opus', name: 'Opus' }
          ]
        },
        effort: null,
        commands: [
          { name: 'clear', description: 'Start over with a fresh conversation' },
          { name: 'compact', description: 'Compact the context', hint: '[focus]' }
        ],
        usage: { used: 50_000, size: 200_000, cost: { amount: 0.12, currency: 'USD' } },
        rateLimits: [],
        modes: null,
        autoApprove: true,
        accepts: { image: true, file: true },
        steering: false
      })
      expect(events).toContainEqual(expect.objectContaining({ type: 'live', sessionId: session.id }))
    })

    it("tracks Claude Code's plan limits per window from usage updates", async () => {
      const usage = (info: Record<string, unknown>): acp.SessionUpdate => ({
        sessionUpdate: 'usage_update',
        used: 1000,
        size: 200_000,
        _meta: { '_claude/rateLimit': info }
      })
      state.script = async ({ update }) => {
        await update(usage({ status: 'allowed', rateLimitType: 'five_hour', resetsAt: 1_791_873_000 }))
        await update(usage({ status: 'allowed_warning', rateLimitType: 'seven_day', utilization: 0.82 }))
        await update(usage({ status: 'rejected', rateLimitType: 'five_hour', resetsAt: 1_791_873_000, utilization: 100 }))
        // Usage updates without rate-limit info keep what is known.
        await update({ sessionUpdate: 'usage_update', used: 2000, size: 200_000 })
        return 'end_turn'
      }
      const session = await manager.createSession('/w', 'fake')
      await manager.send(session.id, 'hi', null)
      expect(manager.openSession(session.id).live.rateLimits).toEqual([
        { window: 'seven_day', status: 'warning', utilization: 82 },
        { window: 'five_hour', status: 'rejected', utilization: 100, resetsAt: 1_791_873_000_000 }
      ])
    })

    it("shares the account's plan limits across the agent's sessions", async () => {
      const first = await manager.createSession('/w', 'fake')
      const second = await manager.createSession('/w', 'fake')
      state.script = async ({ update }) => {
        await update({
          sessionUpdate: 'usage_update',
          used: 1000,
          size: 200_000,
          _meta: { '_claude/rateLimit': { status: 'allowed_warning', rateLimitType: 'five_hour', utilization: 0.9 } }
        })
        return 'end_turn'
      }
      await manager.send(first.id, 'hi', null)
      const limits = [{ window: 'five_hour', status: 'warning', utilization: 90 }]
      expect(manager.openSession(second.id).live.rateLimits).toEqual(limits)
      expect(events).toContainEqual({ type: 'live', sessionId: second.id, live: expect.objectContaining({ rateLimits: limits }) })
      // The renderer gets them per agent too, for the New session menu.
      expect(events).toContainEqual({ type: 'rateLimits', agentId: 'fake', limits })
      expect(manager.rateLimits()).toEqual({ fake: limits })
      // A session opened later starts with them too.
      const third = await manager.createSession('/w', 'fake')
      expect(manager.openSession(third.id).live.rateLimits).toEqual(limits)
    })

    it('drops a plan limit once its window resets', async () => {
      let clock = 1000
      await manager.dispose()
      manager = new SessionManager({
        store,
        emit: (e) => events.push(e),
        getAgentConfig: () => config,
        agentEnv: () => ({}),
        connect: (_config, _env, handlers) => AgentConnection.open(agentApp(state), handlers),
        runInTerminal: runInTerminal as never,
        now: () => clock
      })
      state.script = async ({ update }) => {
        await update({
          sessionUpdate: 'usage_update',
          used: 1000,
          size: 200_000,
          // Resets at 2000 ms.
          _meta: { '_claude/rateLimit': { status: 'allowed_warning', rateLimitType: 'five_hour', utilization: 0.9, resetsAt: 2 } }
        })
        return 'end_turn'
      }
      const session = await manager.createSession('/w', 'fake')
      await manager.send(session.id, 'hi', null)
      expect(manager.openSession(session.id).live.rateLimits).toHaveLength(1)
      clock = 2000
      await vi.waitFor(() => expect(manager.openSession(session.id).live.rateLimits).toEqual([]), { timeout: 3000 })
    })

    it('resumes a session on the agent when it is opened', async () => {
      state.configOptions = [MODEL]
      const session = await manager.createSession('/w', 'fake')
      await manager.dispose()
      manager = makeManager()
      expect(manager.openSession(session.id).live.attached).toBe(false)
      await vi.waitFor(() => expect(manager.openSession(session.id).live.attached).toBe(true))
      expect(state.loads).toEqual([session.acpSessionId])
      expect(manager.openSession(session.id).live.model?.current).toBe('default')
    })

    it('sets the model per session and re-applies it on resume', async () => {
      state.configOptions = [MODEL]
      const session = await manager.createSession('/w', 'fake')
      await manager.setChoice(session.id, 'model', 'opus')
      expect(manager.openSession(session.id).live.model?.current).toBe('opus')
      expect(store.getSession(session.id)?.model).toBe('opus')

      // The agent forgets it (a fresh process); Gloss sets it again when resuming.
      state.configOptions = [MODEL]
      await manager.dispose()
      manager = makeManager()
      await manager.send(session.id, 'hi', null)
      expect(state.configChanges).toEqual([`${session.acpSessionId}:model=opus`, `${session.acpSessionId}:model=opus`])
    })

    it('sets the effort per session and re-applies it after the model on resume', async () => {
      state.configOptions = [MODEL, EFFORT]
      const session = await manager.createSession('/w', 'fake')
      // Claude's "default" is replaced by the level its adapter recommends.
      expect(manager.openSession(session.id).live.effort).toEqual({
        configId: 'effort',
        current: 'medium',
        options: [
          { value: 'default', name: 'Default' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' }
        ]
      })
      await manager.setChoice(session.id, 'model', 'opus')
      await manager.setChoice(session.id, 'effort', 'high')
      expect(manager.openSession(session.id).live).toMatchObject({ model: { current: 'opus' }, effort: { current: 'high' } })
      expect(store.getSession(session.id)).toMatchObject({ model: 'opus', effort: 'high' })

      state.configOptions = [MODEL, EFFORT]
      await manager.dispose()
      manager = makeManager()
      await manager.send(session.id, 'hi', null)
      const id = session.acpSessionId
      expect(state.configChanges).toEqual([
        `${id}:effort=medium`,
        `${id}:model=opus`,
        `${id}:effort=high`,
        `${id}:model=opus`,
        `${id}:effort=high`
      ])
    })

    it('pins a level again when a model switch puts the effort back on default', async () => {
      state.configOptions = [MODEL, EFFORT]
      state.afterConfigChange = (configId, options) =>
        configId === 'model' ? options.map((o) => (o.id === 'effort' && o.type === 'select' ? { ...o, currentValue: 'default' } : o)) : options
      const session = await manager.createSession('/w', 'fake')
      await manager.setChoice(session.id, 'effort', 'high')
      await manager.setChoice(session.id, 'model', 'opus')
      expect(manager.openSession(session.id).live.effort?.current).toBe('high')
      const id = session.acpSessionId
      expect(state.configChanges).toEqual([`${id}:effort=medium`, `${id}:effort=high`, `${id}:model=opus`, `${id}:effort=high`])
    })

    it("follows the agent's config updates and skips an effort the model doesn't offer", async () => {
      state.configOptions = [MODEL, EFFORT]
      const session = await manager.createSession('/w', 'fake')
      await manager.setChoice(session.id, 'effort', 'high')
      // A model without effort levels: the agent drops the option.
      state.script = async ({ update }) => {
        await update({ sessionUpdate: 'config_option_update', configOptions: [MODEL] })
        return 'end_turn'
      }
      await manager.send(session.id, 'hi', null)
      expect(manager.openSession(session.id).live.effort).toBeNull()
      await expect(manager.setChoice(session.id, 'effort', 'high')).rejects.toThrow(/choice of effort/)

      state.configOptions = [MODEL]
      await manager.dispose()
      manager = makeManager()
      state.script = async () => 'end_turn'
      await manager.send(session.id, 'again', null)
      expect(state.configChanges).toEqual([`${session.acpSessionId}:effort=medium`, `${session.acpSessionId}:effort=high`])
    })
  })

  describe('attachments', () => {
    it('sends images and files after the text and stores them on the message', async () => {
      state.promptCapabilities = { image: true, embeddedContext: true }
      const session = await manager.createSession('/w', 'fake')
      const attachments = [
        { kind: 'image' as const, name: 'shot.png', mimeType: 'image/png', data: 'iVBOR' },
        { kind: 'file' as const, name: 'notes.md', path: '/w/notes.md', mimeType: 'text/markdown', text: '# Notes' }
      ]
      await manager.send(session.id, 'look', null, attachments)
      expect(state.promptBlocks.at(-1)).toEqual([
        { type: 'text', text: 'look' },
        { type: 'image', data: 'iVBOR', mimeType: 'image/png' },
        { type: 'resource', resource: { uri: pathToFileURL('/w/notes.md').href, text: '# Notes', mimeType: 'text/markdown' } }
      ])
      expect(manager.openSession(session.id).messages[0].attachments).toEqual(attachments)
    })

    it("sends an annotated screenshot's pin list after the text, and threads on its pins", async () => {
      state.promptCapabilities = { image: true, embeddedContext: true }
      const session = await manager.createSession('/w', 'fake')
      const shot = {
        kind: 'image' as const,
        name: 'screenshot.png',
        mimeType: 'image/png',
        data: 'iVBOR',
        pins: [
          { x: 10, y: 20, note: 'The legend covers the last bar' },
          { x: 30, y: 40, note: '' }
        ]
      }
      await manager.send(session.id, 'fix these', null, [shot])
      const list = 'Screenshot with 2 numbered pins:\n1: The legend covers the last bar\n2: (no note)'
      expect(state.promptBlocks.at(-1)).toEqual([
        { type: 'text', text: `fix these\n\n${list}` },
        { type: 'image', data: 'iVBOR', mimeType: 'image/png' }
      ])
      const sent = manager.openSession(session.id).messages[0]
      expect(sent).toMatchObject({ text: 'fix these', wireText: `fix these\n\n${list}`, attachments: [shot] })

      // The anchor comes from the message, whatever the renderer said the note was.
      const thread = manager.createThread(session.id, sent.id, { kind: 'pin', image: 0, pin: 1, note: 'x', text: 'x' })
      expect(thread.anchor).toEqual({ kind: 'pin', image: 0, pin: 1, note: 'The legend covers the last bar', text: 'Pin 1: The legend covers the last bar' })
      expect(manager.createThread(session.id, sent.id, { kind: 'pin', image: 0, pin: 1, note: '', text: '' }).id).toBe(thread.id)
      await manager.send(session.id, 'move it above the plot', thread.id)
      expect(state.prompts.at(-1)).toBe('[re: screenshot pin 1 "The legend covers the last bar"]\nmove it above the plot')
      const second = manager.createThread(session.id, sent.id, { kind: 'pin', image: 0, pin: 2, note: '', text: '' })
      await manager.send(session.id, 'and this?', second.id)
      expect(state.prompts.at(-1)).toBe('[re: screenshot pin 2]\nand this?')

      expect(() => manager.createThread(session.id, sent.id, { kind: 'pin', image: 0, pin: 3, note: '', text: '' })).toThrow(/pin/)
      const answer = manager.openSession(session.id).messages.find((m) => m.role === 'agent')!
      expect(() => manager.createThread(session.id, answer.id, { kind: 'pin', image: 0, pin: 1, note: '', text: '' })).toThrow(/sent/)
    })

    it('numbers several annotated screenshots in one message', async () => {
      state.promptCapabilities = { image: true, embeddedContext: true }
      const session = await manager.createSession('/w', 'fake')
      const image = (note: string) => ({ kind: 'image' as const, name: 'shot.png', mimeType: 'image/png', data: 'iVBOR', pins: [{ x: 1, y: 1, note }] })
      await manager.send(session.id, '', null, [image('before'), { kind: 'image', name: 'plain.png', mimeType: 'image/png', data: 'x' }, image('after')])
      expect(state.prompts.at(-1)).toBe('Screenshot 1 with 1 numbered pin:\n1: before\n\nScreenshot 2 with 1 numbered pin:\n1: after')
      const sent = manager.openSession(session.id).messages[0]
      const thread = manager.createThread(session.id, sent.id, { kind: 'pin', image: 2, pin: 1, note: '', text: '' })
      await manager.send(session.id, 'why?', thread.id)
      expect(state.prompts.at(-1)).toBe('[re: screenshot 2 pin 1 "after"]\nwhy?')
    })

    it('fails the turn when the agent does not accept an attachment', async () => {
      const session = await manager.createSession('/w', 'fake')
      const result = await manager.send(session.id, 'look', null, [
        { kind: 'image', name: 'a.png', mimeType: 'image/png', data: 'x' }
      ])
      expect(result.error).toMatch(/images/)
      expect(state.prompts).toEqual([])
    })
  })

  describe('shared sessions', () => {
    /** A turn taken in the agent's CLI: saved to the session's history, unseen by Gloss. */
    function cliTurn(acpSessionId: string, text: string, reply: string): void {
      state.clock++
      save(
        state,
        acpSessionId,
        { sessionUpdate: 'user_message_chunk', content: { type: 'text', text }, messageId: `cli-u${state.clock}` },
        { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply }, messageId: `cli-a${state.clock}` }
      )
    }

    beforeEach(() => {
      state.canList = true
      state.canClose = true
      let n = 0
      // Like Claude Code, answers carry a message id that the replay repeats.
      state.script = async ({ say, text }) => {
        await say(`Re: ${text.split('\n').pop()}`, `a${++n}`)
        return 'end_turn'
      }
    })

    it('pulls in turns taken in the CLI before the next prompt, keeping ids and threads', async () => {
      const session = await manager.createSession('/w', 'fake')
      await manager.send(session.id, 'first', null)
      const answer = manager.openSession(session.id).messages[1]
      const thread = manager.createThread(session.id, answer.id, { kind: 'selection', start: 0, end: 3, text: 'Re:' })
      await manager.send(session.id, 'in thread', thread.id)
      const before = manager.openSession(session.id).messages

      cliTurn(session.acpSessionId, 'from the cli', 'cli answer')
      cliTurn(session.acpSessionId, `${wireTag('Re:')}\nback in the thread`, 'thread answer')
      const changed = state.updatedAt.get(session.acpSessionId)!
      await manager.send(session.id, 'next', null)

      expect(state.closes).toEqual([session.acpSessionId])
      expect(state.loads).toEqual([session.acpSessionId])
      const view = manager.openSession(session.id)
      expect(view.messages.map((m) => [m.seq, m.text, m.threadId])).toEqual([
        [0, 'first', null],
        [1, 'Re: first', null],
        [2, 'in thread', thread.id],
        [3, 'Re: in thread', thread.id],
        [4, 'from the cli', null],
        [5, 'cli answer', null],
        [6, 'back in the thread', thread.id],
        [7, 'thread answer', thread.id],
        [8, 'next', null],
        [9, 'Re: next', null]
      ])
      expect(view.messages.slice(0, 4).map((m) => m.id)).toEqual(before.map((m) => m.id))
      expect(view.threads).toEqual([thread])
      // Messages from elsewhere are timed by the agent's last change before the load.
      expect(view.messages[4].createdAt).toBe(Date.parse(changed))
      expect(events).toContainEqual({ type: 'sessionSynced', sessionId: session.id })
    })

    it("keeps a screenshot's pins and pin threads through a sync", async () => {
      state.promptCapabilities = { image: true, embeddedContext: true }
      const session = await manager.createSession('/w', 'fake')
      const shot = { kind: 'image' as const, name: 'screenshot.png', mimeType: 'image/png', data: 'iVBOR', pins: [{ x: 5, y: 6, note: 'here' }] }
      await manager.send(session.id, 'look', null, [shot])
      const sent = manager.openSession(session.id).messages[0]
      const thread = manager.createThread(session.id, sent.id, { kind: 'pin', image: 0, pin: 1, note: '', text: '' })
      await manager.send(session.id, 'about this', thread.id)

      cliTurn(session.acpSessionId, 'from the cli', 'cli answer')
      await manager.send(session.id, 'next', null)

      expect(state.loads).toEqual([session.acpSessionId])
      const view = manager.openSession(session.id)
      expect(view.messages[0]).toMatchObject({ id: sent.id, text: 'look', attachments: [shot] })
      expect(view.threads).toEqual([thread])
      expect(view.messages.find((m) => m.text === 'about this')?.threadId).toBe(thread.id)
    })

    it("gives the agent Gloss's instructions on session/new and session/load", async () => {
      const session = await manager.createSession('/w', 'fake')
      await manager.send(session.id, 'one', null)
      cliTurn(session.acpSessionId, 'from the cli', 'cli answer')
      await manager.refreshSession(session.id)
      expect(state.metas).toEqual([
        { method: 'new', meta: { instructions: 'new' } },
        { method: 'load', meta: { instructions: 'load' } }
      ])
    })

    it('places a reply sent to main from elsewhere in the main thread', async () => {
      const session = await manager.createSession('/w', 'fake')
      await manager.send(session.id, 'first', null)
      const answer = manager.openSession(session.id).messages[1]
      const thread = manager.createThread(session.id, answer.id, { kind: 'selection', start: 0, end: 3, text: 'Re:' })
      await manager.send(session.id, 'in thread', thread.id)
      cliTurn(session.acpSessionId, `${toMainTag('Re:')}\nback to main`, 'main answer')
      await manager.refreshSession(session.id)
      expect(manager.openSession(session.id).messages.slice(4).map((m) => [m.text, m.threadId])).toEqual([
        ['back to main', null],
        ['main answer', null]
      ])
    })

    it("doesn't reload when nothing changed elsewhere", async () => {
      const session = await manager.createSession('/w', 'fake')
      await manager.send(session.id, 'one', null)
      await manager.send(session.id, 'two', null)
      await manager.refreshSession(session.id)
      expect(state.closes).toEqual([])
      expect(state.loads).toEqual([])
    })

    it('reloads an open session when its history changed elsewhere, but not during a turn', async () => {
      const session = await manager.createSession('/w', 'fake')
      await manager.send(session.id, 'one', null)
      cliTurn(session.acpSessionId, 'from the cli', 'cli answer')
      await manager.refreshSession(session.id)
      expect(manager.openSession(session.id).messages.map((m) => m.text)).toEqual([
        'one',
        'Re: one',
        'from the cli',
        'cli answer'
      ])

      let release!: () => void
      const gate = new Promise<void>((r) => (release = r))
      state.script = async ({ say }) => {
        await gate
        await say('done', 'a-late')
        return 'end_turn'
      }
      const turn = manager.send(session.id, 'slow', null)
      await vi.waitFor(() => expect(state.prompts.at(-1)).toBe('slow'))
      state.clock++
      touch(state, session.acpSessionId)
      await manager.refreshSession(session.id)
      expect(state.closes).toEqual([session.acpSessionId])
      release()
      await turn
    })

    it('keeps the history before a compaction, which the replay no longer has', async () => {
      const session = await manager.createSession('/w', 'fake')
      await manager.send(session.id, 'one', null)
      await manager.send(session.id, 'two', null)
      // After a compaction, Claude Code's history starts at its summary.
      state.transcripts.set(session.acpSessionId, [
        {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: 'This session is being continued from a previous conversation that ran out of context.' },
          messageId: 'summary'
        },
        { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Re: two' }, messageId: 'a2' }
      ])
      cliTurn(session.acpSessionId, 'three', 'Re: three')
      await manager.refreshSession(session.id)
      expect(manager.openSession(session.id).messages.map((m) => m.text)).toEqual([
        'one',
        'Re: one',
        'two',
        'Re: two',
        'three',
        'Re: three'
      ])
    })

    it("skips Claude Code's marker of a cancelled turn", async () => {
      const session = await manager.createSession('/w', 'fake')
      await manager.send(session.id, 'one', null)
      save(state, session.acpSessionId, {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: '[Request interrupted by user]' },
        messageId: 'marker'
      })
      cliTurn(session.acpSessionId, 'go on', 'going')
      await manager.refreshSession(session.id)
      expect(manager.openSession(session.id).messages.map((m) => m.text)).toEqual(['one', 'Re: one', 'go on', 'going'])
    })

    it('removes what the agent no longer has, with the threads anchored there', async () => {
      const session = await manager.createSession('/w', 'fake')
      await manager.send(session.id, 'one', null)
      const kept = state.transcripts.get(session.acpSessionId)!
      await manager.send(session.id, 'two', null)
      const answer = manager.openSession(session.id).messages[3]
      manager.createThread(session.id, answer.id, { kind: 'selection', start: 0, end: 3, text: 'Re:' })
      // Rewound in the CLI to after the first turn, then continued.
      state.transcripts.set(session.acpSessionId, kept)
      cliTurn(session.acpSessionId, 'instead', 'other answer')
      await manager.refreshSession(session.id)
      const view = manager.openSession(session.id)
      expect(view.messages.map((m) => m.text)).toEqual(['one', 'Re: one', 'instead', 'other answer'])
      expect(view.threads).toEqual([])
    })

    it('reads attached files back from the replay and keeps the ones Gloss sent', async () => {
      state.promptCapabilities = { embeddedContext: true }
      const file = { kind: 'file' as const, name: 'notes.md', path: fileURLToPath(pathToFileURL('/w/notes.md')), text: '# Notes' }
      const session = await manager.createSession('/w', 'fake')
      await manager.send(session.id, 'look', null, [file])
      cliTurn(session.acpSessionId, 'more', 'ok')
      await manager.refreshSession(session.id)
      expect(manager.openSession(session.id).messages.map((m) => [m.text, m.attachments])).toEqual([
        ['look', [file]],
        ['Re: look', undefined],
        ['more', undefined],
        ['ok', undefined]
      ])

      // Opened fresh from the agent's copy, the file comes back from the replay.
      state.sessions.add('cli-1')
      state.history.set('cli-1', state.transcripts.get(session.acpSessionId)!)
      const imported = await manager.importSession('/w', 'fake', 'cli-1', 'Copy')
      const look = manager.openSession(imported.id).messages[0]
      expect([look.text, look.attachments]).toEqual(['look', [{ kind: 'file', name: 'notes.md', path: file.path, text: '# Notes' }]])
    })

    it('deletes a session the agent no longer has, unless it never had a message', async () => {
      const used = await manager.createSession('/w', 'fake')
      await manager.send(used.id, 'hi', null)
      const unused = await manager.createSession('/w', 'fake')
      state.sessions.clear()
      await manager.dispose()
      manager = makeManager()

      manager.openSession(used.id)
      await vi.waitFor(() =>
        expect(events).toContainEqual({ type: 'sessionDeleted', sessionId: used.id, deletedOutside: { title: 'hi' } })
      )
      expect(store.getSession(used.id)).toBeUndefined()

      await expect(manager.send(unused.id, 'hello', null)).resolves.toEqual({ stopReason: 'end_turn' })
      expect(store.getSession(unused.id)?.acpSessionId).not.toBe(unused.acpSessionId)
      expect(events.some((e) => e.type === 'notice')).toBe(false)
    })

    it('reports other load failures instead of starting a new agent session', async () => {
      const session = await manager.createSession('/w', 'fake')
      await manager.send(session.id, 'hi', null)
      await manager.dispose()
      manager = makeManager()
      state.failLoad = true
      const result = await manager.send(session.id, 'again', null)
      expect(result.error).toMatch(/couldn't resume it: .*transcript unreadable/)
      expect(store.getSession(session.id)?.acpSessionId).toBe(session.acpSessionId)
    })

    it('asks to quit Codex instead of starting a new session when Codex holds it', async () => {
      const session = await manager.createSession('/w', 'fake')
      await manager.send(session.id, 'hi', null)
      await manager.dispose()
      manager = makeManager()
      state.loadInUse = true
      const result = await manager.send(session.id, 'again', null)
      expect(result.error).toBe('This session is open in Codex. Quit Codex to continue here.')
      expect(store.getSession(session.id)?.acpSessionId).toBe(session.acpSessionId)
    })

    it("takes the agent's title unless the session was renamed in Gloss", async () => {
      const session = await manager.createSession('/w', 'fake')
      state.listed = [{ sessionId: session.acpSessionId, cwd: '/w', title: 'Fix the  build' }]
      await manager.agentSessions('/w', 'fake')
      expect(store.getSession(session.id)?.title).toBe('Fix the build')
      manager.renameSession(session.id, 'Mine')
      state.listed = [{ sessionId: session.acpSessionId, cwd: '/w', title: 'Something else' }]
      await manager.agentSessions('/w', 'fake')
      expect(store.getSession(session.id)?.title).toBe('Mine')
    })
  })

  describe('review sessions', () => {
    const DIFF: ReviewDiff = {
      baseRef: 'origin/main',
      base: 'base123',
      headRef: null,
      head: 'head456',
      files: [
        {
          path: 'src/a.ts',
          status: 'modified',
          binary: false,
          state: 'committed',
          additions: 2,
          deletions: 0,
          hunks: [
            {
              header: '@@ -10,1 +10,3 @@',
              lines: [
                { kind: 'context', old: 10, new: 10, text: 'const a = 1' },
                { kind: 'add', old: null, new: 11, text: 'const b = 2' },
                { kind: 'add', old: null, new: 12, text: 'const c = 3' }
              ]
            }
          ]
        }
      ]
    }
    const FINDINGS = [
      'The change adds two constants.',
      '```gloss-findings',
      JSON.stringify([
        { file: 'src/a.ts', side: 'new', start: 11, end: 12, severity: 'bug', title: 'Unused constants', body: 'Nothing reads b or c.' },
        { file: 'src/elsewhere.ts', side: 'new', start: 3, end: 3, severity: 'nit', title: 'Not in the diff', body: '' }
      ]),
      '```'
    ].join('\n')
    const lineAnchor = { kind: 'line' as const, file: 'src/a.ts', side: 'new' as const, start: 10, end: 10, text: 'const a = 1', lines: ['const a = 1'] }

    const OPEN_PR: PullRequest = {
      number: 7,
      title: 'Add constants',
      url: 'https://github.com/o/r/pull/7',
      state: 'open',
      checks: null,
      review: null,
      baseRef: 'main'
    }
    /** The branch's pull request, as gh reports it. */
    let pr: PullRequest | null

    function reviewManager(p4 = false): SessionManager {
      return new SessionManager({
        store,
        emit: (e) => events.push(e),
        getAgentConfig: () => ({ ...config, sessionMeta: (instructions) => ({ new: { instructions }, load: { instructions } }) }),
        agentEnv: () => ({ FAKE: '1' }),
        connect: (_config, _env, handlers) => AgentConnection.open(agentApp(state), handlers),
        runInTerminal: runInTerminal as never,
        now: () => 1000,
        versionControl: () => p4 ? 'perforce' : 'git',
        perforce: {
          workspace: async () => ({ client: 'test-client', root: '/repo', user: 'test', server: 'local', unicode: true }),
          diff: async (_cwd, ref) => ({ ...DIFF, baseRef: ref, base: ref, headRef: null, head: 'have', perforce: { workspace: { client: 'test-client', root: '/repo', user: 'test', server: 'local', unicode: true }, change: ref.split(':').at(-1)!, project: '/repo' } }),
          file: async () => ['from Perforce'], filePath: async () => '/repo/src/a.ts',
          refs: async () => ({ bases: [], commits: [], repoUrl: null, defaultBase: perforceRef('test-client') }),
          notOpened: async (_cwd, paths) => paths.length
        },
        git: {
          pullRequest: async () => pr,
          pullRequestBase: async (_cwd, branch) => `origin/${branch}`,
          defaultBranch: async () => 'origin/trunk',
          currentBranch: async () => 'feature',
          mergeBase: async (_cwd, ref) => `mb:${ref}`,
          commits: async (_cwd, since) => [{ sha: 'c1', subject: `since ${since}`, at: 1 }],
          repoUrl: async () => 'https://github.com/o/r',
          readDiff: async (_cwd, baseRef, headRef) =>
            headRef === null ? DIFF : { ...DIFF, baseRef, base: baseRef, headRef, head: 'commit789' },
          readFile: async () => null
        }
      })
    }

    /** Opens a review, runs it and waits for the review to end. */
    async function startReview(): Promise<Session> {
      const session = await manager.createReview('/repo', 'fake')
      await manager.runReview(session.id)
      await vi.waitFor(() => expect(events.some((e) => e.type === 'turnEnd' && e.sessionId === session.id)).toBe(true))
      return session
    }

    beforeEach(async () => {
      pr = OPEN_PR
      await manager.dispose()
      manager = reviewManager()
      state.script = async ({ say, text }) => {
        await say(isFirstPass(text) ? FINDINGS : `Re: ${text.split('\n').pop()}`)
        return 'end_turn'
      }
    })

    it('persists Perforce review selection, routes findings and refreshes without Git ranges', async () => {
      await manager.dispose()
      manager = reviewManager(true)
      const session = await startReview()
      expect(session.review?.baseRef).toBe(perforceRef('test-client'))
      expect(state.prompts[0]).toContain('p4 opened')
      expect(state.prompts[0]).not.toContain('git diff')
      expect(store.listThreads(session.id).length).toBeGreaterThan(0)
      expect(await manager.reviewFile(session.id, 'src/a.ts')).toEqual(['from Perforce'])
      await manager.setReviewRange(session.id, { baseRef: perforceRef('test-client', '12') })
      expect(store.getSession(session.id)?.review?.baseRef).toBe(perforceRef('test-client', '12'))
      expect((await manager.reviewDiff(session.id)).perforce?.change).toBe('12')
      await expect(manager.setReviewRange(session.id, { baseRef: 'main' })).rejects.toThrow('version control')
      await manager.dispose()
      manager = reviewManager(false)
      expect((await manager.reviewDiff(session.id)).perforce?.change).toBe('12')
    })

    it('rejects worktree operations in Perforce projects', async () => {
      await manager.dispose()
      manager = reviewManager(true)
      await expect(manager.startWorktreeSession('/repo', 'fake')).rejects.toThrow('Worktrees require Git')
      await expect(manager.startSessionIn('/repo', '/other', 'fake')).rejects.toThrow('Worktrees require Git')
    })

    it('limits the unopened check to reported edits from the latest turn', async () => {
      await manager.dispose()
      manager = reviewManager(true)
      const session = await manager.createReview('/repo', 'fake')
      state.script = async ({ update }) => {
        await update({ sessionUpdate: 'tool_call', toolCallId: 'edit', title: 'Edit file', kind: 'edit', status: 'completed', locations: [{ path: '/repo/src/a.ts' }], content: [{ type: 'diff', path: '/repo/src/a.ts', oldText: 'before', newText: 'after' }] })
        await update({ sessionUpdate: 'tool_call', toolCallId: 'read', title: 'Read file', kind: 'read', status: 'completed', locations: [{ path: '/repo/src/elsewhere.ts' }] })
        return 'end_turn'
      }
      await manager.send(session.id, 'Fix it', null)
      expect(await manager.notOpened(session.id)).toBe(1)
      state.script = async () => 'end_turn'
      await manager.send(session.id, 'Explain it', null)
      expect(await manager.notOpened(session.id)).toBe(0)
    })

    it('starts a new review of a given range', async () => {
      const sha = 'b'.repeat(40)
      const session = await manager.createReview('/repo', 'fake', { baseRef: sha, headRef: 'HEAD' })
      expect(session).toMatchObject({ title: 'Review: feature', review: { baseRef: sha, headRef: 'HEAD' } })
      await manager.runReview(session.id)
      await vi.waitFor(() => expect(state.prompts).toHaveLength(1))
      expect(state.prompts[0]).toContain(`\`git diff ${sha} commit789\``)
      expect(state.prompts[0]).not.toContain('pull request')
    })

    it('reviews against the default branch without an open pull request', async () => {
      pr = { ...OPEN_PR, state: 'merged' }
      const session = await manager.createReview('/repo', 'fake')
      expect(session).toMatchObject({ title: 'Review: feature', review: { baseRef: 'origin/trunk' } })
      expect(session.review?.headRef).toBeUndefined()
      await manager.runReview(session.id)
      await vi.waitFor(() => expect(state.prompts).toHaveLength(1))
      expect(state.prompts[0]).not.toContain('pull request')
    })

    it('opens a draft with nothing sent, listed once a message is sent with the range', async () => {
      const session = await manager.createReview('/repo', 'fake')
      expect(session.draft).toBe(true)
      // The agent session exists, so the status line works, but nothing is sent or listed.
      expect(state.sessions.has(session.acpSessionId)).toBe(true)
      expect(manager.listSessions()).toEqual([])
      await new Promise((r) => setTimeout(r, 20))
      expect(state.prompts).toEqual([])

      await manager.send(session.id, 'What changed?', null)
      expect(state.prompts[0]).toBe(
        '[The diff under review is now `git diff base123` (it includes uncommitted changes) plus new files from `git ls-files --others --exclude-standard`.]\nWhat changed?'
      )
      expect(store.getSession(session.id)?.draft).toBeUndefined()
      expect(manager.listSessions().map((s) => s.id)).toEqual([session.id])
      expect(events.some((e) => e.type === 'session' && e.session.id === session.id && !e.session.draft)).toBe(true)
      // Told once.
      await manager.send(session.id, 'And?', null)
      expect(state.prompts[1]).toBe('And?')
    })

    it('lists a draft when a line thread is replied to', async () => {
      const session = await manager.createReview('/repo', 'fake')
      const thread = manager.createThread(session.id, null, lineAnchor)
      await manager.send(session.id, 'Why?', thread.id)
      expect(state.prompts[0]).toMatch(/^\[The diff under review is now .*\]\n\[re: src\/a\.ts:10 "const a = 1"\]\nWhy\?$/)
      expect(manager.listSessions().map((s) => s.id)).toEqual([session.id])
    })

    it('keeps one draft per project: shows it again, or replaces it with a new one', async () => {
      state.canClose = true
      const draft = await manager.createReview('/repo', 'fake')
      expect((await manager.createReview('/repo', 'fake')).id).toBe(draft.id)

      const sha = 'c'.repeat(40)
      const fresh = await manager.createReview('/repo', 'fake', { baseRef: sha })
      expect(fresh.id).not.toBe(draft.id)
      expect(store.getSession(draft.id)).toBeUndefined()
      expect(events).toContainEqual({ type: 'sessionDeleted', sessionId: draft.id })
      expect(state.closes).toContain(draft.acpSessionId)
      expect((await manager.createReview('/repo', 'fake')).id).toBe(fresh.id)
    })

    it('drops drafts left from the last run, keeping reviews something was sent in', async () => {
      const draft = await manager.createReview('/other', 'fake')
      const used = await startReview()
      await manager.dispose()
      manager = reviewManager()
      expect(store.getSession(draft.id)).toBeUndefined()
      expect(store.getSession(used.id)).toBeDefined()
    })

    it('offers merge bases and commits, and tells the agent once when the range changes', async () => {
      const session = await startReview()
      // The pull request's base is the default, so it comes first.
      expect(await manager.reviewRefs(session.id)).toEqual({
        bases: [
          { ref: 'origin/main', sha: 'mb:origin/main' },
          { ref: 'origin/trunk', sha: 'mb:origin/trunk' }
        ],
        commits: [{ sha: 'c1', subject: 'since mb:origin/trunk', at: 1 }],
        repoUrl: 'https://github.com/o/r',
        defaultBase: 'origin/main'
      })

      const sha = 'a'.repeat(40)
      const diff = await manager.setReviewRange(session.id, { baseRef: sha, headRef: 'HEAD' })
      expect(diff).toMatchObject({ base: sha, headRef: 'HEAD', head: 'commit789' })
      expect(store.getSession(session.id)?.review).toEqual({ baseRef: sha, headRef: 'HEAD' })
      expect(events).toContainEqual({ type: 'session', session: expect.objectContaining({ review: { baseRef: sha, headRef: 'HEAD' } }) })
      await expect(manager.setReviewRange(session.id, { baseRef: '--output=x' })).rejects.toThrow('Not a commit')

      await manager.send(session.id, 'Look again', null)
      const note = `[The diff under review is now \`git diff ${sha} commit789\`.]`
      expect(state.prompts[1]).toBe(`${note}\nLook again`)
      const sent = store.listMessages(session.id).filter((m) => m.role === 'user').pop()
      expect(sent).toMatchObject({ text: 'Look again', wireText: `${note}\nLook again` })
      await manager.send(session.id, 'And again', null)
      expect(state.prompts[2]).toBe('And again')
    })

    it('runs a review with the review instructions, and opens a thread per finding on the diff', async () => {
      const session = await startReview()
      expect(session).toMatchObject({ title: 'Review: #7 Add constants', titleSet: true, review: { baseRef: 'origin/main' } })
      expect(state.prompts).toHaveLength(1)
      // The prompt names the diff, so no range note goes before it.
      expect(isFirstPass(state.prompts[0])).toBe(true)
      expect(state.prompts[0]).toContain('git diff base123')
      expect(state.prompts[0]).toContain('pull request #7')
      expect((state.metas[0].meta as { instructions: string }).instructions).toContain(REVIEW_INSTRUCTIONS)
      expect(REVIEW_INSTRUCTIONS).toContain('```gloss-findings')

      const threads = store.listThreads(session.id)
      expect(threads).toHaveLength(1)
      expect(threads[0]).toMatchObject({
        anchorMessageId: null,
        anchor: { kind: 'line', file: 'src/a.ts', side: 'new', start: 11, end: 12, lines: ['const b = 2', 'const c = 3'] },
        finding: { severity: 'bug', title: 'Unused constants', body: 'Nothing reads b or c.' }
      })
      expect(events).toContainEqual({ type: 'thread', thread: threads[0] })
      expect(store.getSession(session.id)?.openThreads).toBe(1)

      // The same findings listed again open nothing new.
      state.script = async ({ say }) => (await say(FINDINGS), 'end_turn')
      await manager.send(session.id, 'Review again', null)
      expect(store.listThreads(session.id)).toHaveLength(1)
    })

    it('tags line threads with the file and lines, and resolves and reopens them', async () => {
      const session = await startReview()
      const thread = manager.createThread(session.id, null, lineAnchor)
      expect(manager.createThread(session.id, null, { ...lineAnchor, text: 'const' })).toEqual(thread)
      await manager.send(session.id, 'Why a constant?', thread.id)
      expect(state.prompts.at(-1)).toBe('[re: src/a.ts:10 "const a = 1"]\nWhy a constant?')
      expect(store.getSession(session.id)?.openThreads).toBe(2)

      const resolved = manager.resolveThread(session.id, thread.id, true)
      expect(resolved.resolvedAt).toBe(1000)
      expect(store.getThread(thread.id)?.resolvedAt).toBe(1000)
      expect(store.getSession(session.id)?.openThreads).toBe(1)
      expect(manager.resolveThread(session.id, thread.id, false).resolvedAt).toBeUndefined()
      expect(store.getSession(session.id)?.openThreads).toBe(2)
    })

    it('keeps line anchors to review sessions, with a valid range', async () => {
      const chat = await manager.createSession('/repo', 'fake')
      expect(() => manager.createThread(chat.id, null, lineAnchor)).toThrow(/review session/)
      const review = await startReview()
      expect(() => manager.createThread(review.id, null, { ...lineAnchor, end: 12 })).toThrow(/Invalid thread anchor/)
      expect(() => manager.resolveThread(chat.id, 'nope', true)).toThrow(/Unknown thread/)
    })

    it('reads the diff for the renderer, only for a review', async () => {
      const review = await startReview()
      expect(await manager.reviewDiff(review.id)).toBe(DIFF)
      const chat = await manager.createSession('/repo', 'fake')
      expect(() => manager.reviewDiff(chat.id)).toThrow(/Only a review session/)
    })

    it('places messages from the CLI tagged with a line thread back in that thread', async () => {
      state.canList = true
      state.canClose = true
      const session = await startReview()
      const thread = manager.createThread(session.id, null, lineAnchor)
      await manager.send(session.id, 'in the thread', thread.id)
      save(
        state,
        session.acpSessionId,
        { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: `${threadTag(lineAnchor)}\nfrom the cli` }, messageId: 'cli-u' },
        { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'cli answer' }, messageId: 'cli-a' }
      )
      await manager.refreshSession(session.id)
      const fromCli = store.listMessages(session.id).find((m) => m.text === 'from the cli')
      expect(fromCli?.threadId).toBe(thread.id)
      expect(store.listMessages(session.id).find((m) => m.text === 'cli answer')?.threadId).toBe(thread.id)
      // Line threads have no message to go with: they survive the sync.
      expect(store.getThread(thread.id)).toBeDefined()
    })
  })

  describe('fork threads', () => {
    const anchor = { kind: 'listItem' as const, path: [0], text: 'Rename the helper' }

    /** A Claude session with one answered turn, the anchor's message, and a fork thread on it. */
    async function forked(): Promise<{ sessionId: string; threadId: string; forkId: string; source: string }> {
      state.script = async ({ say, sessionId, text }) => {
        await say(sessionId.startsWith('fork-') ? `fork says: ${text.split('\n').at(-1)}` : `main says: ${text}`)
        return 'end_turn'
      }
      const session = await manager.createSession('/project', 'claude')
      await manager.send(session.id, 'list the work', null)
      const answer = store.listMessages(session.id).find((m) => m.role === 'agent')!
      const thread = await manager.createForkThread(session.id, answer.id, anchor)
      return { sessionId: session.id, threadId: thread.id, forkId: thread.fork!.sessionId, source: store.getSession(session.id)!.acpSessionId }
    }

    it('forks the whole session into a hidden session that runs the thread', async () => {
      const { sessionId, threadId, forkId, source } = await forked()
      expect(state.forks).toEqual([{ sessionId: source, messageId: '' }])
      const fork = store.getSession(forkId)!
      expect(fork.forkOf).toEqual({ sessionId, threadId })
      expect(fork.acpSessionId).toMatch(/^fork-/)
      expect(manager.listSessions().map((s) => s.id)).toEqual([sessionId])
      expect(events).toContainEqual({ type: 'thread', thread: expect.objectContaining({ id: threadId, fork: { sessionId: forkId } }) })

      events = []
      await expect(manager.send(sessionId, 'do it', threadId)).resolves.toEqual({ stopReason: 'end_turn' })
      // The first message names the point and says it is a fork; the session is the fork's.
      expect(state.prompts.at(-1)).toBe(`${threadTag(anchor)}\n${FORK_NOTE}\ndo it`)
      expect(state.loads.at(-1)).toBe(fork.acpSessionId)
      expect(events).toContainEqual({ type: 'turnStart', sessionId: forkId, threadId, forkOf: { sessionId, threadId } })
      // Its log shows as the thread of the parent; what it inherited isn't shown again.
      const shown = events.flatMap((e) => (e.type === 'message' ? [e.message] : []))
      expect(shown.every((m) => m.sessionId === sessionId && m.threadId === threadId)).toBe(true)
      expect(events.some((e) => e.type === 'session' && e.session.id === forkId)).toBe(false)

      await manager.send(sessionId, 'and test it', threadId)
      expect(state.prompts.at(-1)).toBe('and test it')
      const view = manager.openSession(sessionId)
      expect(view.messages.filter((m) => m.threadId === threadId).map((m) => [m.sessionId, m.role, m.text])).toEqual([
        [sessionId, 'user', 'do it'],
        [sessionId, 'agent', 'fork says: do it'],
        [sessionId, 'user', 'and test it'],
        [sessionId, 'agent', 'fork says: and test it']
      ])
      expect(view.messages.filter((m) => m.threadId === null).map((m) => m.text)).toEqual(['list the work', 'main says: list the work'])
      expect(view.forks).toEqual([expect.objectContaining({ threadId, sessionId: forkId, running: false })])
      // The parent's own conversation never got the thread's messages.
      expect(state.transcripts.get(source)!.filter((u) => u.sessionUpdate === 'user_message_chunk')).toHaveLength(1)
    })

    it('runs a fork turn while the main turn is still going', async () => {
      const { sessionId, threadId, forkId } = await forked()
      let release!: () => void
      const gate = new Promise<void>((r) => (release = r))
      state.script = async ({ say, sessionId: acpId, text }) => {
        if (!acpId.startsWith('fork-')) await gate
        await say(acpId.startsWith('fork-') ? 'fork done' : `main says: ${text}`)
        return 'end_turn'
      }
      const main = manager.send(sessionId, 'long job', null)
      await vi.waitFor(() => expect(state.prompts.at(-1)).toBe('long job'))
      await expect(manager.send(sessionId, 'side question', threadId)).resolves.toEqual({ stopReason: 'end_turn' })
      expect(manager.openSession(sessionId).turn).toEqual({ threadId: null })
      release()
      await main
      expect(store.listMessages(forkId).filter((m) => m.threadId === threadId).map((m) => m.text)).toEqual([
        'side question',
        'fork done'
      ])
    })

    it("refuses a fork for an agent that can't fork, and keeps forks out of /clear and rewind", async () => {
      const plain = await manager.createSession('/project', 'opencode')
      await manager.send(plain.id, 'hi', null)
      const answer = store.listMessages(plain.id).find((m) => m.role === 'agent')!
      await expect(manager.createForkThread(plain.id, answer.id, anchor)).rejects.toThrow("Fake Agent can't fork sessions.")
      expect(store.listThreads(plain.id)).toEqual([])

      const { sessionId, threadId, forkId } = await forked()
      await expect(manager.send(sessionId, '/clear', threadId)).rejects.toThrow("/clear doesn't work in a fork thread")
      await expect(manager.rewindSession(forkId, 'x')).rejects.toThrow("can't be rewound")
      expect(() => manager.openSession(forkId)).toThrow()
    })

    it('sends to main with the fork summary since its last one', async () => {
      const { sessionId, threadId, forkId } = await forked()
      await manager.send(sessionId, 'do it', threadId)
      state.script = async ({ say, sessionId: acpId, text }) => {
        await say(acpId.startsWith('fork-') ? (text === FORK_SUMMARY_PROMPT ? 'Renamed it in a.ts.' : 'ok') : `main says: ${text.split('\n')[0]}`)
        return 'end_turn'
      }
      await expect(manager.send(sessionId, 'looks good', null, [], threadId)).resolves.toEqual({ stopReason: 'end_turn' })
      const prompts = state.prompts.slice(-2)
      expect(prompts[0]).toBe(FORK_SUMMARY_PROMPT)
      expect(prompts[1]).toBe(withForkSummary(`${toMainTag(anchor.text)}\nlooks good`, 'Renamed it in a.ts.'))
      // The summary turn stays out of the thread; main shows the user's text, with the summary in its wire.
      const view = manager.openSession(sessionId)
      expect(view.messages.filter((m) => m.threadId === threadId).map((m) => m.text)).toEqual(['do it', 'fork says: do it'])
      expect(store.listMessages(forkId).filter((m) => m.threadId === null).map((m) => m.text).slice(-2)).toEqual([
        FORK_SUMMARY_LABEL,
        'Renamed it in a.ts.'
      ])
      const sent = view.messages.find((m) => m.text === 'looks good')!
      expect(sent.threadId).toBeNull()
      expect(splitForkSummary(sent.wireText!)).toEqual({ wire: `${toMainTag(anchor.text)}\nlooks good`, summary: 'Renamed it in a.ts.' })

      // The next message in the thread isn't taken for the fork's first.
      await manager.send(sessionId, 'one more', threadId)
      expect(state.prompts.at(-1)).toBe('one more')

      // Not while the fork is working.
      let release!: () => void
      const gate = new Promise<void>((r) => (release = r))
      state.script = async ({ say }) => { await gate; await say('ok'); return 'end_turn' }
      const busy = manager.send(sessionId, 'more', threadId)
      await vi.waitFor(() => expect(manager.openSession(sessionId).forks[0].running).toBe(true))
      await expect(manager.send(sessionId, 'now', null, [], threadId)).rejects.toThrow("Wait for the fork's turn to finish")
      release()
      await busy
    })

    it("keeps a fork's thread across a restart, sending later messages untagged", async () => {
      const { sessionId, threadId, forkId } = await forked()
      await manager.send(sessionId, 'do it', threadId)
      await manager.dispose()
      manager = makeManager()
      await manager.send(sessionId, 'again', threadId)
      expect(state.prompts.at(-1)).toBe('again')
      const inThread = store.listMessages(forkId).filter((m) => m.threadId === threadId)
      expect(inThread.map((m) => m.text)).toEqual(['do it', 'fork says: do it', 'again', 'fork says: again'])
      // The inherited conversation stays out of the thread.
      expect(store.listMessages(forkId).filter((m) => m.threadId === null).map((m) => m.text)).toEqual([
        'list the work',
        'main says: list the work'
      ])
    })

    it('places messages sent to the fork elsewhere in its thread', async () => {
      state.canList = true
      state.canClose = true
      const { sessionId, threadId, forkId } = await forked()
      await manager.send(sessionId, 'do it', threadId)
      const fork = store.getSession(forkId)!
      save(
        state,
        fork.acpSessionId,
        { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'from the cli' }, messageId: 'cli-u' },
        { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'cli answer' }, messageId: 'cli-a' }
      )
      manager.openFork(forkId)
      await vi.waitFor(() => expect(store.listMessages(forkId).some((m) => m.text === 'from the cli')).toBe(true))
      expect(store.listMessages(forkId).filter((m) => m.threadId === threadId).map((m) => m.text)).toEqual([
        'do it',
        'fork says: do it',
        'from the cli',
        'cli answer'
      ])
    })

    it('deletes the fork with its thread and its session, on the agent too', async () => {
      state.canDelete = true
      const { sessionId, threadId, forkId } = await forked()
      await manager.send(sessionId, 'do it', threadId)
      const forkAcp = store.getSession(forkId)!.acpSessionId
      await manager.clearSession(sessionId)
      expect(store.getSession(forkId)).toBeUndefined()
      await vi.waitFor(() => expect(state.deleted).toContain(forkAcp))

      const again = await forked()
      await manager.send(again.sessionId, 'do it', again.threadId)
      const againAcp = store.getSession(again.forkId)!.acpSessionId
      await manager.deleteSession(again.sessionId)
      expect(store.getSession(again.forkId)).toBeUndefined()
      expect(state.deleted).toContain(againAcp)
    })

    it("finds a fork's messages in its thread, without what it inherited", async () => {
      const { sessionId, threadId } = await forked()
      await manager.send(sessionId, 'do it', threadId)
      const found = store.search({ query: 'says', scope: 'session', sessionId, kind: 'agent' }).results
      expect(found.map((r) => [r.sessionId, r.threadId]).sort()).toEqual([[sessionId, null], [sessionId, threadId]].sort())
    })
  })
  describe('sub-agents', () => {
    const launch = (root: string, child: string, title = 'Read a.txt'): acp.SessionUpdate[] => [
      { sessionUpdate: 'subagent_update', sessionId: child, title, description: 'Explore', state: { state: 'running' } } as acp.SessionUpdate,
      {
        sessionUpdate: 'session_message',
        messageId: `launch-${child}`,
        senderSessionId: root,
        recipientSessionId: child,
        content: [{ type: 'text', text: `Do ${title}` }]
      } as acp.SessionUpdate
    ]
    const finish = (root: string, child: string, answer: string): acp.SessionUpdate[] => [
      { sessionUpdate: 'subagent_update', sessionId: child, state: { state: 'idle', stopReason: 'end_turn' } } as acp.SessionUpdate,
      {
        sessionUpdate: 'session_message',
        messageId: `launch-${child}:reply`,
        senderSessionId: child,
        recipientSessionId: root,
        content: [{ type: 'text', text: '<tools-used-before-summary>Read</tools-used-before-summary>\n' }, { type: 'text', text: answer }]
      } as acp.SessionUpdate
    ]
    const read = (id: string, status: acp.ToolCallStatus): acp.SessionUpdate => ({ sessionUpdate: 'tool_call', toolCallId: id, title: 'Read a.txt', kind: 'read', status })

    it('declares the draft subagents capability only when asked to', async () => {
      const handlers = { onUpdate: () => {}, onPermission: async () => ({ outcome: { outcome: 'cancelled' as const } }), onStderr: () => {}, onClosed: () => {} }
      const plain = await AgentConnection.open(agentApp(state), handlers)
      expect(state.clientCapabilities?.subagents).toBeUndefined()
      const withSubagents = await AgentConnection.open(agentApp(state), handlers, undefined, undefined, false, true)
      expect(state.clientCapabilities?.subagents).toEqual({})
      plain.dispose()
      withSubagents.dispose()
    })

    it("keeps a sub-agent's work out of the main text, in a card where it was launched", async () => {
      state.script = async ({ sessionId, say, update, updateAs }) => {
        await say('Starting the review')
        for (const u of launch(sessionId, 'child-1')) await update(u)
        await updateAs('child-1', read('r1', 'pending'))
        await updateAs('child-1', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'alp' }, messageId: 'm1' })
        await updateAs('child-1', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ha' }, messageId: 'm1' })
        await updateAs('child-1', { sessionUpdate: 'tool_call_update', toolCallId: 'r1', status: 'completed' })
        for (const u of finish(sessionId, 'child-1', 'alpha')) await update(u)
        await say(' and it said alpha.')
        return 'end_turn'
      }
      const session = await manager.createSession('/w', 'fake')
      await manager.send(session.id, 'review it', null)
      const view = manager.openSession(session.id)
      expect(view.messages.map((m) => [m.seq, m.role, m.text])).toEqual([
        [0, 'user', 'review it'],
        [1, 'agent', 'Starting the review'],
        [3, 'agent', ' and it said alpha.']
      ])
      expect(view.toolCalls).toHaveLength(1)
      const card = view.toolCalls[0]
      expect(card).toMatchObject({ id: 'launch-child-1', messageSeq: 2, kind: 'subagent', title: 'Read a.txt', status: 'completed', threadId: null })
      expect(subagentOf(card)).toEqual({
        acpSessionId: 'child-1',
        role: 'Explore',
        prompt: 'Do Read a.txt',
        reply: 'alpha',
        state: 'idle',
        stopReason: 'end_turn',
        startedAt: 1000,
        endedAt: 1000,
        feed: [
          { type: 'tool', id: 'r1', title: 'Read a.txt', kind: 'read', status: 'completed' },
          { type: 'text', id: 'm1', text: 'alpha' }
        ]
      })
    })

    it("asks a sub-agent's permission in its card's thread, and stops one sub-agent alone", async () => {
      let outcome: acp.RequestPermissionResponse | undefined
      let stop: (() => void) | undefined
      const stopped = new Promise<void>((resolve) => (stop = resolve))
      state.script = async ({ sessionId, update, requestPermissionAs }) => {
        for (const u of launch(sessionId, 'child-1')) await update(u)
        outcome = await requestPermissionAs('child-1', 'Edit a.txt')
        stop!()
        // Waits for Gloss to stop it.
        await vi.waitFor(() => expect(state.cancelled).toContain('child-1'))
        await update({ sessionUpdate: 'subagent_update', sessionId: 'child-1', state: { state: 'idle', stopReason: 'cancelled' } } as acp.SessionUpdate)
        return 'end_turn'
      }
      const session = await manager.createSession('/w', 'fake')
      const turn = manager.send(session.id, 'go', null)
      await stopped
      // Approved for the session, like the parent's own requests: not dropped as unknown.
      expect(outcome).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } })
      await manager.stopSubagent(session.id, 'launch-child-1')
      await turn
      expect(state.cancelled).toEqual(['child-1'])
      expect(manager.openSession(session.id).toolCalls[0]).toMatchObject({ status: 'cancelled' })
    })

    it('rebuilds a card and its feed from a load, keeping when Gloss saw it run', async () => {
      state.canClose = true
      state.script = async ({ sessionId, update, updateAs }) => {
        for (const u of launch(sessionId, 'child-1')) await update(u)
        await updateAs('child-1', read('r1', 'completed'))
        for (const u of finish(sessionId, 'child-1', 'alpha')) await update(u)
        return 'end_turn'
      }
      const session = await manager.createSession('/w', 'fake')
      await manager.send(session.id, 'review it', null)
      const root = session.acpSessionId
      const as = (sessionId: string, updates: acp.SessionUpdate[]): acp.SessionNotification[] => updates.map((update) => ({ sessionId, update }))
      state.replays.set(root, [
        ...as(root, [{ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'review it' }, messageId: 'u-1-0' }]),
        ...as(root, launch(root, 'child-1')),
        ...as('child-1', [read('r1', 'completed'), read('r2', 'completed')]),
        ...as(root, finish(root, 'child-1', 'alpha'))
      ])
      await manager.restartSession(session.id)
      expect(state.loads).toEqual([root])
      const view = manager.openSession(session.id)
      expect(view.toolCalls).toHaveLength(1)
      const s = subagentOf(view.toolCalls[0])!
      expect(s.feed.map((i) => i.id)).toEqual(['r1', 'r2'])
      expect(s).toMatchObject({ acpSessionId: 'child-1', reply: 'alpha', startedAt: 1000, endedAt: 1000 })
      expect(view.messages.map((m) => m.text)).toEqual(['review it'])
    })
  })
})

describe('folderWhere', () => {
  it('names the parent folder, with the home folder as ~', () => {
    const home = process.platform === 'win32' ? 'C:\\Users\\you' : '/home/you'
    const sep = process.platform === 'win32' ? '\\' : '/'
    expect(folderWhere(`${home}${sep}Desktop${sep}cachekit`, home)).toBe(`~${sep}Desktop`)
    expect(folderWhere(`${home}${sep}cachekit`, home)).toBe('~')
    expect(folderWhere('/srv/app/', home)).toBe('/srv')
    expect(folderWhere('/app', home)).toBe('/')
    expect(folderWhere('C:\\app', '')).toBe('C:\\')
  })
})

describe('SessionManager worktrees', () => {
  type Tree = WorktreeEntry & { work?: UnfinishedWork }
  let store: Store
  let events: GlossEvent[]
  let state: FakeAgent
  let manager: SessionManager
  let trees: Tree[]
  let removed: string[]
  let setup: { command: string; release(result: { output: string; exitCode: number | null }): void }[]
  let settings: { base?: string; setup?: string; place?: string }
  let placeReset: string[]

  const clean: UnfinishedWork = { uncommitted: 0, unpushed: 0, pr: null }
  const git: WorktreeGit = {
    list: async () => trees.map(({ work: _, ...e }) => e),
    unfinished: async (path) => trees.find((t) => t.path === path)?.work ?? clean,
    create: async (_project, root, _base, prefix) => {
      const name = `n${trees.length}`
      const tree = { path: `${root}/${name}`, branch: `${prefix}${name}`, head: null, main: false }
      trees.push(tree)
      return tree
    },
    remove: async (_project, path) => {
      removed.push(path)
      trees = trees.filter((t) => t.path !== path)
    },
    rename: async (path, _from, prefix, slug) => {
      const tree = trees.find((t) => t.path === path)!
      tree.branch = `${prefix}${slug}`
      return tree.branch
    },
    setup: (_cwd, command) => new Promise((resolve) => setup.push({ command, release: resolve }))
  }

  beforeEach(() => {
    store = new Store(':memory:')
    events = []
    state = fakeAgent()
    trees = [{ path: '/project', branch: 'dev', head: null, main: true }]
    removed = []
    setup = []
    settings = {}
    placeReset = []
    manager = new SessionManager({
      store,
      emit: (e) => events.push(e),
      getAgentConfig: () => config,
      agentEnv: () => ({}),
      connect: (_config, _env, handlers) => AgentConnection.open(agentApp(state), handlers),
      runInTerminal: vi.fn(async () => 0) as never,
      now: () => 1000,
      worktreeGit: git,
      worktreeRoot: '/wt',
      worktreeSettings: () => settings,
      placeRemoved: (project) => { placeReset.push(project); settings.place = 'folder' }
    })
  })

  afterEach(async () => {
    await manager.dispose()
    store.close()
  })

  it('starts a session in a new worktree that belongs to the project, and tells the agent once', async () => {
    const session = await manager.startWorktreeSession('/project', 'claude')
    expect(session).toMatchObject({ cwd: '/wt/n1', project: '/project' })
    expect(manager.listProjects().map((p) => p.path)).toEqual(['/project'])
    expect(events.some((e) => e.type === 'worktrees' && e.project === '/project')).toBe(true)
    await manager.send(session.id, 'first', null)
    await manager.send(session.id, 'second', null)
    expect(state.prompts[0]).toBe('[You are working in a git worktree at /wt/n1, on branch gloss/first. The project folder is /project.]\nfirst')
    expect(trees.find((t) => t.path === '/wt/n1')!.branch).toBe('gloss/first')
    expect(store.listWorktrees()[0].branch).toBe('gloss/first')
    expect(state.prompts[1]).toBe('second')
    const first = store.listMessages(session.id).find((m) => m.role === 'user')!
    expect(first.text).toBe('first')
    expect(store.getSession(session.id)!.title).toBe('first')
    expect(state.cwds.get(store.getSession(session.id)!.acpSessionId)).toBe('/wt/n1')
  })

  it('holds messages until setup finishes, then sends them', async () => {
    settings.setup = 'npm install'
    const session = await manager.startWorktreeSession('/project', 'claude')
    await vi.waitFor(() => expect(setup).toHaveLength(1))
    expect(await manager.send(session.id, 'go', null)).toEqual({ queued: true })
    expect(state.prompts).toEqual([])
    const running = store.listToolCalls(session.id)[0]
    expect(running).toMatchObject({ title: 'npm install', kind: 'execute', status: 'in_progress' })
    setup[0].release({ output: 'added 3 packages', exitCode: 0 })
    await vi.waitFor(() => expect(state.prompts).toHaveLength(1))
    expect(state.prompts[0]).toMatch(/^\[You are working in a git worktree at .*\]\ngo$/)
    expect(store.listToolCalls(session.id)[0]).toMatchObject({
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: '```console\nadded 3 packages\n```' } }]
    })
  })

  it('keeps the session when setup fails, and pauses what waits for it', async () => {
    settings.setup = 'npm install'
    const session = await manager.startWorktreeSession('/project', 'claude')
    await vi.waitFor(() => expect(setup).toHaveLength(1))
    await manager.send(session.id, 'go', null)
    setup[0].release({ output: 'npm error ERESOLVE', exitCode: 1 })
    await vi.waitFor(() => expect(store.listToolCalls(session.id)[0]?.status).toBe('failed'))
    expect(store.getSession(session.id)).toBeDefined()
    expect(trees.some((t) => t.path === '/wt/n1')).toBe(true)
    expect(events.findLast((e) => e.type === 'queue')).toMatchObject({ queue: { paused: true, items: [{ text: 'go' }] } })
    expect(events.some((e) => e.type === 'notice' && e.sessionId === session.id)).toBe(true)
    expect(state.prompts).toEqual([])
    manager.resumeQueue(session.id)
    await vi.waitFor(() => expect(state.prompts).toHaveLength(1))
  })

  it('removes a worktree it made with its last session, unless work is left or it is the default place', async () => {
    const a = await manager.startWorktreeSession('/project', 'claude')
    const b = manager.startSession(a.cwd, 'claude', { project: '/project', branch: 'gloss/n1' })
    await manager.deleteSession(a.id)
    expect(removed).toEqual([])
    trees.find((t) => t.path === a.cwd)!.work = { uncommitted: 2, unpushed: 0, pr: null }
    await manager.deleteSession(b.id)
    expect(removed).toEqual([])

    const c = await manager.startWorktreeSession('/project', 'claude')
    settings.place = c.cwd
    await manager.deleteSession(c.id)
    expect(removed).toEqual([])

    const d = await manager.startWorktreeSession('/project', 'claude')
    await manager.deleteSession(d.id)
    expect(removed).toEqual([d.cwd])
    expect(store.listWorktrees().map((w) => w.path)).not.toContain(d.cwd)
  })

  it("never removes a worktree it didn't make by itself", async () => {
    trees.push({ path: '/mine', branch: 'feature-x', head: null, main: false })
    const session = await manager.startSessionIn('/project', '/mine', 'claude')
    expect(session).toMatchObject({ cwd: '/mine', project: '/project' })
    await manager.deleteSession(session.id)
    expect(removed).toEqual([])
  })

  it('removes a worktree with its sessions on request, and New session goes back to the project folder', async () => {
    trees.push({ path: '/mine', branch: 'feature-x', head: null, main: false })
    const session = await manager.startSessionIn('/project', '/mine', 'claude')
    settings.place = '/mine'
    await manager.removeProjectWorktree('/project', '/mine')
    expect(removed).toEqual(['/mine'])
    expect(store.getSession(session.id)).toBeUndefined()
    expect(placeReset).toEqual(['/project'])
    await expect(manager.removeProjectWorktree('/project', '/project')).rejects.toThrow()
  })

  it("drops a repository's folder under the worktree root once its last worktree is gone, and nothing else", async () => {
    const root = mkdtempSync(join(tmpdir(), 'gloss-wt-root-'))
    const repoFolder = join(root, 'project')
    mkdirSync(join(repoFolder, 'a'), { recursive: true })
    mkdirSync(join(repoFolder, 'b'), { recursive: true })
    trees.push({ path: join(repoFolder, 'a'), branch: 'gloss/a', head: null, main: false }, { path: join(repoFolder, 'b'), branch: 'gloss/b', head: null, main: false })
    const elsewhere = mkdtempSync(join(tmpdir(), 'gloss-wt-mine-'))
    mkdirSync(join(elsewhere, 'c'))
    trees.push({ path: join(elsewhere, 'c'), branch: 'feature-c', head: null, main: false })
    const tidy = new SessionManager({
      store, emit: () => {}, getAgentConfig: () => config, agentEnv: () => ({}),
      connect: (_config, _env, handlers) => AgentConnection.open(agentApp(state), handlers),
      runInTerminal: vi.fn(async () => 0) as never,
      worktreeRoot: root,
      worktreeGit: { ...git, remove: async (_p, path) => { rmSync(path, { recursive: true, force: true }); trees = trees.filter((t) => t.path !== path) } }
    })
    try {
      await tidy.removeProjectWorktree('/project', join(repoFolder, 'a'))
      expect(existsSync(repoFolder)).toBe(true)
      await tidy.removeProjectWorktree('/project', join(repoFolder, 'b'))
      expect(existsSync(repoFolder)).toBe(false)
      expect(existsSync(root)).toBe(true)
      // A worktree outside the root leaves its folder's parent alone.
      await tidy.removeProjectWorktree('/project', join(elsewhere, 'c'))
      expect(existsSync(elsewhere)).toBe(true)
    } finally {
      await tidy.dispose()
      rmSync(root, { recursive: true, force: true })
      rmSync(elsewhere, { recursive: true, force: true })
    }
  })

  it("lists the agent's sessions in each worktree, with their folder and without the note in titles", async () => {
    state.canList = true
    trees.push({ path: '/wt/old', branch: 'gloss/old', head: null, main: false })
    state.listed = [
      { sessionId: 'here', cwd: '/project', title: 'In the folder' },
      { sessionId: 'there', cwd: '/wt/old', title: '[You are working in a git worktree at /wt/old, on branch gloss/old. The project folder is /project.] Fix it' }
    ]
    const listed = await manager.agentSessions('/project', 'claude')
    expect(listed.map((s) => [s.acpSessionId, s.title, s.cwd])).toEqual([
      ['here', 'In the folder', undefined],
      ['there', 'Fix it', '/wt/old']
    ])
  })
})

describe('Usage-limit auto-continue', () => {
  let store: Store
  let events: GlossEvent[]
  let state: FakeAgent
  let manager: SessionManager
  let autoContinue: boolean
  let planUsage: ReturnType<typeof vi.fn<(agentId: string, cwd: string) => Promise<import('../shared/types').PlanUsage | null>>>
  let now: number

  function makeManager(): SessionManager {
    return new SessionManager({
      store,
      emit: (e) => events.push(e),
      getAgentConfig: (id) => ({ ...config, id, name: id }),
      agentEnv: () => ({}),
      connect: (_c, _env, handlers) => AgentConnection.open(agentApp(state), handlers),
      runInTerminal: vi.fn(async () => 0) as never,
      now: () => now,
      autoContinueAtUsageLimit: () => autoContinue,
      planUsage: (agentId, cwd) => planUsage(agentId, cwd),
      resumeBufferMs: 0
    })
  }

  beforeEach(() => {
    vi.useFakeTimers()
    now = Date.parse('2026-11-19T03:00:00Z')
    store = new Store(':memory:')
    events = []
    state = fakeAgent()
    autoContinue = true
    planUsage = vi.fn(async () => null)
    manager = makeManager()
  })

  afterEach(async () => {
    await manager.dispose()
    store.close()
    vi.useRealTimers()
  })

  it('auto-continues Claude in the same thread using live rateLimit resetsAt and drains queued messages', async () => {
    const resetsAt = now + 90_000
    let turn = 0
    state.script = async ({ say, update }) => {
      turn++
      if (turn === 1) {
        await say('Initial answer')
        return 'end_turn'
      }
      if (turn === 2) {
        await update({
          sessionUpdate: 'usage_update',
          used: 100,
          size: 1000,
          _meta: { '_claude/rateLimit': { rateLimitType: 'five_hour', status: 'rejected', resetsAt: resetsAt / 1000 } }
        })
        throw new acp.RequestError(-32603, "You've hit your limit")
      }
      await say('Finished after reset')
      return 'end_turn'
    }

    const session = await manager.startSession('/repo', 'claude')
    await manager.send(session.id, 'Start', null)
    const agentMsg = store.listMessages(session.id).find((m) => m.role === 'agent')!
    const thread = manager.createThread(session.id, agentMsg.id, { kind: 'selection', start: 0, end: 7, text: 'Initial' })

    const res = await manager.send(session.id, 'Do big work', thread.id)
    expect(res.error).toContain("You've hit your limit")

    const endEvent = events.filter((e) => e.type === 'turnEnd').at(-1)
    expect(endEvent).toMatchObject({
      type: 'turnEnd',
      threadId: thread.id,
      recovery: { action: 'retry', usageLimit: { resetsAt, scheduled: true } }
    })
    expect(manager.openSession(session.id).scheduledContinue).toEqual({
      threadId: thread.id,
      resumeAt: resetsAt,
      automatic: true
    })

    // Advance wall clock and fake timers past the reset.
    now = resetsAt
    await vi.advanceTimersByTimeAsync(90_000)

    expect(manager.openSession(session.id).scheduledContinue).toBeNull()
    const threadUsers = store.listMessages(session.id).filter((m) => m.threadId === thread.id && m.role === 'user')
    expect(threadUsers.map((m) => m.text)).toEqual(['Do big work', 'Continue where you left off.'])
    expect(state.prompts.at(-1)).toContain('Continue where you left off.')
  })

  it('auto-continues Codex across multi-day weekly resets using promptless planUsage', async () => {
    const weeklyReset = now + 5 * 86_400_000 // 5 days
    planUsage.mockResolvedValue({
      plan: 'Plus',
      available: true,
      limits: [{ label: 'Weekly limit', percent: 100, resetsAt: weeklyReset }],
      extraUsage: null
    })
    let failedOnce = false
    state.script = async ({ say }) => {
      if (!failedOnce) {
        failedOnce = true
        throw new acp.RequestError(-32603, 'Usage limit exceeded', { codexErrorInfo: 'usageLimitExceeded' })
      }
      await say('Back online')
      return 'end_turn'
    }

    const session = await manager.startSession('/repo', 'codex')
    const res = await manager.send(session.id, 'Build feature', null)
    expect(res.error).toContain('Usage limit exceeded')
    expect(planUsage).toHaveBeenCalledWith('codex', '/repo')
    expect(manager.openSession(session.id).scheduledContinue).toEqual({
      threadId: null,
      resumeAt: weeklyReset,
      automatic: true
    })

    // Jump wall clock across 5 days and tick one minute interval.
    now = weeklyReset
    await vi.advanceTimersByTimeAsync(60_000)

    expect(manager.openSession(session.id).scheduledContinue).toBeNull()
    expect(store.listMessages(session.id).filter((m) => m.role === 'user').map((m) => m.text)).toEqual([
      'Build feature',
      'Continue where you left off.'
    ])
  })

  it('parses Antigravity reset duration, respects setting off, and supports manual scheduling + cancel', async () => {
    autoContinue = false
    let failedOnce = false
    state.script = async ({ say }) => {
      if (!failedOnce) {
        failedOnce = true
        throw new acp.RequestError(-32603, 'Individual quota reached. Resets in 2h30m')
      }
      await say('Resumed')
      return 'end_turn'
    }

    const session = await manager.startSession('/repo', 'antigravity')
    await manager.send(session.id, 'Work', null)

    const expectedReset = now + (2 * 3600 + 30 * 60) * 1000
    const endEvent = events.filter((e) => e.type === 'turnEnd').at(-1)
    expect(endEvent).toMatchObject({
      type: 'turnEnd',
      recovery: { action: 'retry', usageLimit: { resetsAt: expectedReset } }
    })
    // Setting is off, so nothing was auto-scheduled.
    expect(manager.openSession(session.id).scheduledContinue).toBeNull()

    // Schedule manually, then cancel it. It must NOT fire.
    manager.scheduleContinue(session.id, null, expectedReset)
    expect(manager.openSession(session.id).scheduledContinue).toEqual({
      threadId: null,
      resumeAt: expectedReset,
      automatic: false
    })
    manager.cancelScheduledContinue(session.id)
    expect(manager.openSession(session.id).scheduledContinue).toBeNull()

    // Re-schedule manually and let it fire.
    manager.scheduleContinue(session.id, null, now + 60_000)
    now += 60_000
    await vi.advanceTimersByTimeAsync(60_000)
    expect(store.listMessages(session.id).filter((m) => m.role === 'user').map((m) => m.text)).toEqual([
      'Work',
      'Continue where you left off.'
    ])
  })

  it('exposes usageLimit without resetsAt when Antigravity reports no reset time and cancels on manual send', async () => {
    let calls = 0
    state.script = async ({ say }) => {
      calls++
      if (calls === 1) throw new acp.RequestError(-32603, 'RESOURCE_EXHAUSTED: individual quota reached')
      await say('OK')
      return 'end_turn'
    }

    const session = await manager.startSession('/repo', 'antigravity')
    await manager.send(session.id, 'Task', null)

    const endEvent = events.filter((e) => e.type === 'turnEnd').at(-1)
    expect(endEvent).toMatchObject({
      type: 'turnEnd',
      recovery: { action: 'retry', usageLimit: {} }
    })
    expect(manager.openSession(session.id).scheduledContinue).toBeNull()

    // User picks a manual time, then sends a manual message before it fires -> cancels schedule.
    manager.scheduleContinue(session.id, null, now + 300_000)
    expect(manager.openSession(session.id).scheduledContinue).not.toBeNull()
    await manager.send(session.id, 'Never mind, do something else', null)
    expect(manager.openSession(session.id).scheduledContinue).toBeNull()
  })
})
