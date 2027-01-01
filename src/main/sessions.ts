// Owns agent connections, session attachment, turns and sign-in.
// The agent sees one linear ACP session per Gloss session. When the agent can load
// its sessions, its copy is the source of truth for the log (SPEC → Shared sessions).
import { forkClaude } from './rewind'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { existsSync, readdirSync, rmdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type * as acp from '@agentclientprotocol/sdk/unstable'
import { pathToFileURL } from 'node:url'
import type { ForkView, GlossEvent, PullRequest, SessionView, TurnResult } from '../shared/ipc'
import type {
  AgentSession,
  Anchor,
  Attachment,
  AuthMethodInfo,
  ConfigChoice,
  Message,
  MessageQueue,
  Plan,
  PlanEntry,
  PlanUsage,
  Project,
  RateLimit,
  ScheduledContinue,
  StartOptions,
  Session,
  SessionLive,
  SessionModes,
  SlashCommand,
  Subagent,
  Thread,
  ToolCall,
  TurnOutcome,
  Worktree
} from '../shared/types'
import { canFork, canRewind, type RewindPoint } from '../shared/composer'
import { CHAT_INSTRUCTIONS, CHATS_NAME, NEW_CHAT_TITLE, NO_SECOND_BRAIN } from '../shared/chats'
import { INCOGNITO_NOTICE, ONLY_CHATS_INCOGNITO } from '../shared/incognito'
import { AGENT_INSTRUCTIONS, FORK_NOTE, FORK_SUMMARY_LABEL, FORK_SUMMARY_PROMPT, forkWireText, pinAnchor, wireText, withForkSummary, withPins } from '../shared/wire'
import {
  findingsBlocks,
  findingThread,
  firstPassPrompt,
  isCommitId,
  linesOf,
  rangeNote,
  REVIEW_INSTRUCTIONS,
  type ReviewCommit,
  type ReviewDiff,
  type ReviewRange,
  type ReviewRefs
} from '../shared/review'
import type { McpServer } from '../shared/mcp'
import type { McpAsk, McpAskAnswer } from './mcpAsk'
import type { PermissionModeSetting } from '../shared/settings'
import { answerError, questionFields, type PermissionChoice, type RequestAnswer, type UserRequest } from '../shared/requests'
import { AgentConnection, isAuthRequired, isResourceNotFound, isSessionInUse, type AgentHandlers, type ClaudeMessageNotification, type SteerOutcome } from './acp'
import type { AgentConfig } from './agents'
import type { Store } from './db'
import { samePath } from './settings'
import { applyFeedUpdate, applyState, cleanReply, messageText, subagentOf, subagentStatus, SUBAGENT_KIND } from '../shared/subagents'
import { isLogUpdate, matchReplay, parseReplay, placeUserMessage, type CachedEntry, type ReplayEntry } from './sync'
import type { TerminalRunner } from './terminal'
import { originRepoUrl, pullRequest } from './git'
import { perforceDiff, perforceFile, perforceFilePath, perforceRefs, perforceWorkspace, perforceNotOpened } from './perforce'
import { perforceLabel, perforceRange, perforceRef } from '../shared/perforce'
import { branchPrefix, branchSlug, createWorktree, hasUnfinishedWork, listWorktrees, removeWorktree, renameWorktreeBranch, unfinishedWork, type UnfinishedWork, type WorktreeEntry } from './worktrees'
import { runComposerShell } from './composerShell'
import { withoutWorktreeNote, worktreeNote } from '../shared/worktree'
import { currentBranch, defaultBranch, mergeBase, pullRequestBase, readReviewDiff, readReviewFile, reviewCommits, workingFilePath } from './review'
import { AUTO_CONTINUE_AGENTS, CONTINUE_AT_USAGE_LIMIT_PROMPT, DEFAULT_RESUME_BUFFER_MS, resolveUsageLimitFailure } from './usageLimit'
import { DEFAULT_PROFILE_ID, parseRun, projectConflictMessage, runId } from '../shared/profiles'

/** Instructions added to Gloss's own for a kind of session (SPEC → Agent instructions). */
type InstructionKind = 'review' | 'chat'

export type SessionManagerDeps = {
  /** How often to check the history of a session with quiet jobs (tests). */
  quietJobPollMs?: number
  store: Store
  emit(event: GlossEvent): void
  getAgentConfig(agentId: string): AgentConfig
  /** Environment for the agent's processes (entrypoint and terminal sign-in). */
  agentEnv(config: AgentConfig): NodeJS.ProcessEnv
  /** Opens an initialized connection to the agent. */
  connect(config: AgentConfig, env: NodeJS.ProcessEnv, handlers: AgentHandlers): Promise<AgentConnection>
  /** Points a launch at the agent's installed CLI, as `connect` does; terminal sign-in needs the same CLI. */
  withCli?(config: AgentConfig, env: NodeJS.ProcessEnv): Promise<{ config: AgentConfig; env: NodeJS.ProcessEnv }>
  runInTerminal: TerminalRunner
  now?(): number
  /** `profile`: the session's profile, whose servers it gets (SPEC → Profiles). */
  mcpServers?(cwd: string, profile: string): McpServer[]
  /** Variables that let a session's stdio MCP servers ask the user through Gloss (see McpAskChannel). */
  mcpAskEnv?(sessionId: string): { name: string; value: string }[]
  /** The permission mode new sessions in `cwd` start in (SPEC → Permission modes); bypass by default. */
  permissionMode?(cwd: string): PermissionModeSetting
  /** Git for review sessions; the real one by default. */
  git?: ReviewGit
  versionControl?(cwd: string): 'git' | 'perforce'
  perforce?: ReviewPerforce
  /** Forks a Claude Code session before a user message (see forkClaude); the Agent SDK by default. */
  forkClaude?(acpSessionId: string, cwd: string, targetUuid: string, configDir?: string): Promise<string | null>
  /** Git for worktrees; the real one by default. */
  worktreeGit?: WorktreeGit
  /** Where new worktrees go, under a folder per repository; `~/.gloss/worktrees` by default. */
  worktreeRoot?: string
  /** A project's worktree settings (SPEC → Worktrees): base branch, setup command, branch prefix and where New session starts. */
  worktreeSettings?(project: string): { base?: string; setup?: string; place?: string; branchPrefix?: string }
  /** The worktree New session started in is gone: it goes back to the project folder. */
  placeRemoved?(project: string): void
  /** Moves a file or folder to the OS trash (Delete project with its folder); Electron's shell.trashItem. */
  trash?(path: string): Promise<void>
  /**
   * The built-in Chats project (SPEC → Chats): `root`, a folder of Gloss's own that stands for it
   * in the project list, and the second brain vault its chats work in (null when the chosen one
   * is gone). `prepare` makes the vault before a chat starts in it (the default one may not exist yet).
   */
  chats?: { root: string; vault(): string | null; prepare?(vault: string): void }
  /** Whether to automatically wait and continue when a supported agent hits a usage limit with a known reset time. */
  autoContinueAtUsageLimit?(): boolean
  /** The main window's profile, which new sessions and projects go in (SPEC → Profiles); Default when omitted. */
  currentProfile?(): string
  /** Whether the profile of a process (see runId) has its agent; every agent when omitted. */
  hasAgent?(run: string): boolean
  /** Promptless plan-usage lookup (Claude /usage or Codex rateLimits/read) to find reset timestamps. */
  /** `run`: the agent process (see runId), whose account's limits these are. */
  planUsage?(run: string, cwd: string): Promise<PlanUsage | null>
  /** Buffer past a reported usage-limit reset timestamp before auto-continuing (tests may set 0). */
  resumeBufferMs?: number
}

/** What worktrees need from git and the shell (SPEC → Worktrees). */
export type WorktreeGit = {
  list(project: string): Promise<WorktreeEntry[]>
  unfinished(path: string, branch: string | null): Promise<UnfinishedWork>
  create(project: string, root: string, base: string | undefined, prefix: string): Promise<{ path: string; branch: string }>
  remove(project: string, path: string, branch: string | null): Promise<void>
  /** Renames a worktree's branch to `<prefix><slug>` (with a number if taken): the new branch. */
  rename(path: string, from: string, prefix: string, slug: string): Promise<string>
  /** Runs the setup command in a new worktree: its output and exit code. */
  setup(cwd: string, command: string): Promise<{ output: string; exitCode: number | null }>
}

const WORKTREE_GIT: WorktreeGit = {
  list: listWorktrees,
  unfinished: unfinishedWork,
  create: createWorktree,
  remove: removeWorktree,
  rename: renameWorktreeBranch,
  // npm install can take a while on a cold cache.
  setup: (cwd, command) => runComposerShell(cwd, command, new AbortController().signal, 30 * 60 * 1000)
}

/** What review sessions need from git (SPEC → Review sessions). */
export type ReviewGit = {
  pullRequest(cwd: string): Promise<PullRequest | null>
  pullRequestBase(cwd: string, branch: string, fetch?: boolean): Promise<string | null>
  defaultBranch(cwd: string, fetch?: boolean): Promise<string | null>
  currentBranch(cwd: string): Promise<string | null>
  mergeBase(cwd: string, ref: string): Promise<string | null>
  commits(cwd: string, since: string | null): Promise<ReviewCommit[]>
  repoUrl(cwd: string): Promise<string | null>
  readDiff(cwd: string, baseRef: string, headRef: string | null): Promise<ReviewDiff>
  readFile(cwd: string, path: string, headRef: string | null): Promise<string[] | null>
}

const GIT: ReviewGit = {
  pullRequest,
  pullRequestBase,
  defaultBranch,
  currentBranch,
  mergeBase,
  commits: reviewCommits,
  repoUrl: originRepoUrl,
  readDiff: readReviewDiff,
  readFile: readReviewFile
}

const PERFORCE = { workspace: perforceWorkspace, diff: perforceDiff, file: perforceFile, filePath: perforceFilePath, refs: perforceRefs, notOpened: perforceNotOpened }
export type ReviewPerforce = typeof PERFORCE

type Turn = {
  threadId: string | null
  /** The agent message that text chunks currently append to. */
  agentMessage?: Message
  /** A tool call or a new plan arrived since the last text; the next text starts a new message below it. */
  afterToolCall: boolean
  /** The plan reported in this turn; later reports replace its entries. */
  plan?: Plan
  cancelled: boolean
  /** The user message that starts the turn, until it is sent: the agent's copy doesn't have it yet. */
  unsent?: string
  /** The user messages sent in it (the first, and any steered in), which record how it ended. */
  messageIds: string[]
  /** The tool calls reported in it, closed when it ends if the agent left them running. */
  toolCallIds: Set<string>
  /** The agent started it on its own (a background job finished), so no prompt is waiting on it. */
  auto?: true
}

/** A job running in the background after its turn ended (SPEC → Background jobs). */
type BackgroundJob = {
  threadId: string | null
  /** The turn that started a job its agent says nothing more about (`quietJobResult`). */
  quietFrom?: Turn
}

/** A sub-agent's session (SPEC → Sub-agents): what its parent said of it, and the card it shows in. */
type SubagentSession = {
  /** The Gloss session it works for. */
  sessionId: string
  title?: string
  role?: string
  state?: acp.StateUpdate
  /** The card: the launching call's id. A sub-agent's own sub-agent shows in its parent's card. */
  launchId?: string
  /** Launched by another sub-agent: a step in that one's feed, with this id. */
  nested: boolean
  nestedLaunchId?: string
}

type SubagentEntry = { title: string; subagent: Subagent }

/** A card's feed is written at most this often while it streams. */
const SUBAGENT_FLUSH_MS = 250
const SUBAGENT_KEY_SEP = '\0'
const subagentKey = (sessionId: string, launchId: string): string => `${sessionId}${SUBAGENT_KEY_SEP}${launchId}`

type SessionRuntime = {
  editedPaths?: Set<string>
  rewinding?: boolean
  resetting?: boolean
  mcpFingerprint?: string
  /** A review's range changed: told to the agent at the start of the next message (SPEC → Review sessions). */
  rangeNote?: string
  /** A worktree session's note, told at the start of its first message (SPEC → Worktrees). */
  worktreeNote?: string
  /** A new worktree's generated branch, renamed after the first message before it goes out. */
  branchToRename?: { project: string; path: string; branch: string; prefix: string }
  /** The worktree's setup command is running: messages wait in the queue. */
  settingUp?: boolean
  /** The worktree's branch is being renamed: messages wait in the queue. */
  renamingBranch?: boolean
  /** The connection the session's ACP session is live on. */
  attachedTo?: AgentConnection
  /** An attach in progress, so concurrent callers share it. */
  attaching?: { conn: AgentConnection; promise: Promise<string> }
  /** session/load is replaying history, collected in `replay` and then synced. */
  loading: boolean
  replay?: acp.SessionUpdate[]
  /** The sub-agents the replay tells, by their launching call's id (SPEC → Sub-agents). */
  replaySubagents?: Map<string, SubagentEntry>
  /** The session is being imported: a failed load removes it instead of starting a new agent session. */
  importing?: boolean
  turn?: Turn
  failures?: Map<string, { signIn: boolean; fromThread: string | null; pending?: boolean }>
  /** Messages sent while a turn was running (SPEC → Queue). */
  queue: MessageQueue
  live: SessionLive
  /** Questions and approvals the agent is waiting on, by id (SPEC → Questions and approvals). */
  requests: Map<string, OpenRequest>
  /** Running background jobs: by Claude Code's task id, or the tool call's id. */
  jobs: Map<string, BackgroundJob>
  /** The thread of the job that last started or ended: where the agent's follow-up goes. */
  lastJobThread?: string | null
  /** The last job ended: the agent's work is over unless it follows up. */
  jobsSettling?: ReturnType<typeof setTimeout>
  /** Checks the session's history for the end of its quiet jobs. */
  quietJobsWatch?: ReturnType<typeof setInterval>
  /** Waiting for a usage limit reset before sending "Continue where you left off.". */
  scheduledContinue?: {
    threadId: string | null
    resumeAt: number
    automatic: boolean
    timer: ReturnType<typeof setTimeout>
  }
  /** Tracks consecutive auto-continue attempts against the same reset timestamp to avoid tight loops. */
  autoContinueChain?: { lastResetsAt: number; attempts: number }
}

/** A request waiting on the user. `settle(null)`: withdrawn, or the turn was cancelled. */
type OpenRequest = { request: UserRequest; settle(answer: RequestAnswer | null): void }

/** What the session's mode is once attached, and what to save on the session. */
type ModeState = { live: Pick<SessionLive, 'modes' | 'autoApprove'>; saved: Pick<Session, 'mode' | 'autoApprove'> }

/** Slash commands Gloss runs itself instead of sending them to the agent. */
const GLOSS_COMMANDS: SlashCommand[] = [{ name: 'clear', description: 'Start over with a fresh conversation' }]

function emptyLive(): SessionLive {
  return {
    attached: false,
    model: null,
    effort: null,
    commands: GLOSS_COMMANDS,
    usage: null,
    rateLimits: [],
    modes: null,
    autoApprove: false,
    accepts: { image: false, file: false },
    steering: false
  }
}

type SignIn = { promise: Promise<boolean>; resolve(ok: boolean): void }

type AgentSlot = {
  connection?: Promise<AgentConnection>
  /** The resolved connection, once `connection` has started. */
  current?: AgentConnection
  /** What the connection was started from. */
  config?: AgentConfig
  /** session/prompt requests in flight. */
  activePrompts: number
  signIn?: SignIn
  /** The account's plan limits, last reported in any of the agent's sessions. */
  rateLimits: RateLimit[]
  /** Drops the limits whose window has reset. */
  rateLimitTimer?: ReturnType<typeof setTimeout>
}

const TITLE_LENGTH = 60
/** How long after the last job ends the agent has to start its follow-up. It took about 0.1 s live. */
const JOBS_SETTLE_MS = 1500
/** How often to check the history of a session with quiet jobs. Listing took about 20 ms live. */
const QUIET_JOB_POLL_MS = 3000

/** A background request found the agent signed out, and didn't ask the user to sign in. */
export class NotSignedInError extends Error {
  constructor(agentName: string) {
    super(`Not signed in to ${agentName}.`)
  }
}

export class SignInCancelledError extends Error {
  constructor() {
    super('Sign-in was cancelled.')
  }
}

/** The folder is already a project of another profile (SPEC → Profiles); the window can switch to it. */
export class ProjectInOtherProfileError extends Error {
  constructor(readonly profile: string, readonly path: string) {
    super(projectConflictMessage(profile, path))
  }
}

/** The agent no longer has the session (it was deleted outside Gloss), so Gloss deleted it too. */
export class SessionGoneError extends Error {
  constructor() {
    super('The agent no longer has this session (it was deleted outside Gloss), so it was removed.')
  }
}

export class SessionManager {
  private readonly runtimes = new Map<string, SessionRuntime>()
  /** ACP session id → Gloss session id. */
  private readonly byAcpId = new Map<string, string>()
  /** A sub-agent's ACP session id → where its updates go (SPEC → Sub-agents). */
  private readonly subagentSessions = new Map<string, SubagentSession>()
  /** Sub-agents being updated, by `subagentKey`: their cards are written at most every SUBAGENT_FLUSH_MS. */
  private readonly subagents = new Map<string, SubagentEntry>()
  private readonly dirtySubagents = new Set<string>()
  private subagentFlush?: ReturnType<typeof setTimeout>
  /** Session state the agent reported for an ACP session before Gloss registered it (during session/new). */
  private readonly pendingLive = new Map<string, Partial<SessionLive>>()
  private readonly agents = new Map<string, AgentSlot>()
  /** A session id → the thread it is shown as, for a fork thread's session; null for others. */
  private readonly forkHomes = new Map<string, Session['forkOf'] | null>()
  private disposed = false
  private readonly deps: SessionManagerDeps

  constructor(deps: SessionManagerDeps) {
    // A fork thread's session is shown as that thread of its parent (SPEC → Fork threads).
    this.deps = { ...deps, emit: (event) => { const shown = this.shown(event); if (shown) deps.emit(shown) } }
    // Draft reviews from the last run: nothing was sent in them, and their agent sessions are gone.
    for (const s of deps.store.listSessions()) if (s.draft) deps.store.deleteSession(s.id)
  }

  /** Where a fork thread's session is shown: its parent and thread. Null for any other session. */
  private forkHome(sessionId: string): Session['forkOf'] | null {
    const known = this.forkHomes.get(sessionId)
    if (known !== undefined) return known
    const session = this.deps.store.getSession(sessionId)
    if (!session) return null
    const home = session.forkOf ?? null
    this.forkHomes.set(sessionId, home)
    return home
  }

  /**
   * An event as the windows see it. A fork's log entries are its thread's, in the parent
   * session; what it inherited from the parent isn't shown again, and the fork's session
   * is never listed. Its running state (turns, queue, status, requests) keeps its own id.
   */
  private shown(event: GlossEvent): GlossEvent | null {
    switch (event.type) {
      case 'message': {
        const home = this.forkHome(event.message.sessionId)
        if (!home) return event
        return event.message.threadId === home.threadId ? { ...event, message: { ...event.message, sessionId: home.sessionId } } : null
      }
      case 'messageText': {
        const home = this.forkHome(event.sessionId)
        if (!home) return event
        return event.threadId === home.threadId ? { ...event, sessionId: home.sessionId } : null
      }
      case 'toolCall': {
        const home = this.forkHome(event.toolCall.sessionId)
        if (!home) return event
        return event.toolCall.threadId === home.threadId ? { ...event, toolCall: { ...event.toolCall, sessionId: home.sessionId } } : null
      }
      case 'plan': {
        const home = this.forkHome(event.plan.sessionId)
        if (!home) return event
        return event.plan.threadId === home.threadId ? { ...event, plan: { ...event.plan, sessionId: home.sessionId } } : null
      }
      case 'messageDeleted':
      case 'sessionSynced': {
        const home = this.forkHome(event.sessionId)
        return home ? { ...event, sessionId: home.sessionId } : event
      }
      case 'notice': {
        const home = this.forkHome(event.sessionId)
        return home ? { ...event, sessionId: home.sessionId, threadId: home.threadId } : event
      }
      case 'live':
      case 'queue':
      case 'requests':
      case 'background':
      case 'scheduledContinue':
      case 'turnStart':
      case 'turnEnd': {
        const home = this.forkHome(event.sessionId)
        return home ? { ...event, forkOf: home } : event
      }
      case 'session':
        return this.forkHome(event.session.id) ? null : event
      case 'sessionDeleted':
      case 'sessionCleared':
      case 'sessionRewound':
        return this.forkHome(event.sessionId) ? null : event
      default:
        return event
    }
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  private runtime(sessionId: string): SessionRuntime {
    let rt = this.runtimes.get(sessionId)
    if (!rt) {
      rt = { loading: false, queue: { items: [], paused: false }, live: emptyLive(), requests: new Map(), jobs: new Map() }
      const session = this.deps.store.getSession(sessionId)
      if (session) rt.live.rateLimits = this.slot(this.run(session)).rateLimits
      this.runtimes.set(sessionId, rt)
    }
    return rt
  }

  private slot(agentId: string): AgentSlot {
    let slot = this.agents.get(agentId)
    if (!slot) {
      slot = { activePrompts: 0, rateLimits: [] }
      this.agents.set(agentId, slot)
    }
    return slot
  }

  /** The agent process a session runs in: its agent's, in its profile (SPEC → Profiles). */
  private run(session: Pick<Session, 'agentId' | 'profile'>): string {
    return runId(session.agentId, session.profile)
  }

  /** The process of a stored session, if it exists. */
  private runOf(sessionId: string): string | undefined {
    const session = this.deps.store.getSession(sessionId)
    return session ? this.run(session) : undefined
  }

  /** The profile new sessions and projects go in: the main window's. */
  private currentProfile(): string {
    return this.deps.currentProfile?.() ?? DEFAULT_PROFILE_ID
  }

  private session(id: string): Session {
    const s = this.deps.store.getSession(id)
    if (!s) throw new Error(`Unknown session ${id}`)
    return s
  }

  // Connections

  private connection(agentId: string): Promise<AgentConnection> {
    const slot = this.slot(agentId)
    if (!slot.connection) {
      const config = this.deps.getAgentConfig(agentId)
      slot.config = config
      const handlers = this.handlers(agentId)
      const pending = this.deps.connect(config, this.deps.agentEnv(config), handlers).then(async (conn) => {
        // The agent's setup may need it started again from a new config, once (see AgentConfig.afterStart).
        let next: AgentConfig | undefined
        try {
          next = await config.afterStart?.(conn)
        } catch (err) {
          console.warn(`[${agentId}] Setup after start failed:`, errorMessage(err))
        }
        if (!next) return conn
        conn.dispose()
        const again = { ...next, profile: config.profile, afterStart: undefined }
        return this.deps.connect(again, this.deps.agentEnv(again), handlers)
      })
      slot.connection = pending
      pending.then(
        (conn) => {
          if (slot.connection === pending) slot.current = conn
        },
        () => {
          if (slot.connection === pending) slot.connection = undefined
        }
      )
    }
    return slot.connection
  }

  /** The agent's `_meta` for session/new or session/load (SPEC → Agent instructions). Review sessions and chats add theirs. */
  private sessionMeta(agentId: string, request: 'new' | 'load', kind?: InstructionKind, incognito = false): Record<string, unknown> | undefined {
    const config = this.deps.getAgentConfig(agentId)
    // An incognito session doesn't get the chat instructions: they send the agent to the vault.
    const extra = kind === 'review' ? REVIEW_INSTRUCTIONS : kind === 'chat' && !incognito ? CHAT_INSTRUCTIONS : null
    const seal = incognito ? config.incognito?.meta : undefined
    // An agent that can't be sealed off is asked not to reach the machine (SPEC → Incognito chats).
    const notice = incognito && !seal ? INCOGNITO_NOTICE : null
    const instructions = [AGENT_INSTRUCTIONS, extra, notice].filter((t) => t !== null).join('\n')
    const meta = config.sessionMeta?.(instructions)[request]
    return seal ? seal(meta ?? {}, instructions) : meta
  }

  /** Whether the session is incognito: a fork thread's session is when its parent is (SPEC → Incognito chats). */
  private incognito(session: Session): boolean {
    const own = session.forkOf ? this.deps.store.getSession(session.forkOf.sessionId) : session
    return own?.incognito === true
  }

  /** A review session or a chat, or a fork of one: it keeps their instructions. */
  private instructionKind(session: Session): InstructionKind | undefined {
    const own = session.forkOf ? this.deps.store.getSession(session.forkOf.sessionId) : session
    if (own?.review) return 'review'
    return own?.project && this.isChats(own.project) ? 'chat' : undefined
  }

  /** Whether `path` is the Chats project (SPEC → Chats). */
  isChats(path: string): boolean {
    return !!this.deps.chats && samePath(path, this.deps.chats.root)
  }

  /** The vault a new chat works in, made if needed; rejects when the chosen one is gone. */
  private chatVault(): string {
    const vault = this.deps.chats?.vault()
    if (!vault) throw new Error(NO_SECOND_BRAIN)
    this.deps.chats?.prepare?.(vault)
    return vault
  }

  /** A session's title before it has one: "New chat" for a chat, else its folder's name. */
  private untitled(cwd: string, project?: string): string {
    return project && this.isChats(project) ? NEW_CHAT_TITLE : folderName(cwd)
  }

  private refuseChats(path: string, what: string): void {
    if (this.isChats(path)) throw new Error(what)
  }

  private get p4(): ReviewPerforce { return this.deps.perforce ?? PERFORCE }

  private get git(): ReviewGit {
    return this.deps.git ?? GIT
  }

  /**
   * The session's MCP servers. An incognito session gets none (SPEC → Incognito chats). Stdio
   * servers also get the session's variables for asking the user through Gloss.
   */
  private mcpServers(sessionId: string, cwd: string, incognito = false): McpServer[] {
    if (incognito) return []
    const known = this.deps.store.getSession(sessionId)
    const profile = known ? known.profile ?? DEFAULT_PROFILE_ID : this.currentProfile()
    const servers = this.deps.mcpServers?.(cwd, profile) ?? []
    const ask = this.deps.mcpAskEnv?.(sessionId) ?? []
    if (!ask.length) return servers
    const names = new Set(ask.map((v) => v.name))
    return servers.map((s) => 'type' in s ? s : { ...s, env: [...s.env.filter((v) => !names.has(v.name)), ...ask] })
  }

  private handlers(agentId: string): AgentHandlers {
    return {
      onUpdate: (n) => this.onUpdate(agentId, n),
      onPermission: (req, signal) => this.onPermission(req, signal),
      onElicitation: (req, signal) => this.onElicitation(req, signal),
      onClaudeMessage: (n) => this.onClaudeMessage(n),
      onStderr: (line) => console.error(`[${agentId}]`, line),
      onClosed: () => this.onClosed(agentId)
    }
  }

  private onClosed(agentId: string): void {
    const slot = this.slot(agentId)
    // Only forget the connection if it is the one that closed, not a newer one.
    if (slot.current?.isClosed) {
      slot.connection = undefined
      slot.current = undefined
    }
    this.detachClosed()
  }

  private detachClosed(): void {
    for (const [id, rt] of this.runtimes) {
      if (rt.attachedTo?.isClosed) {
        rt.attachedTo = undefined
        this.withdrawRequests(id)
        this.setLive(id, { attached: false })
        // Its jobs ended with the process, and a turn it started on its own has no prompt to fail.
        this.endJobs(id, rt)
        if (rt.turn?.auto) void this.endAutoTurn(id, rt, { error: 'The agent process ended.' })
      }
    }
  }

  /** Maps an ACP session to its Gloss session, applying anything the agent reported before. */
  private register(acpSessionId: string, sessionId: string): void {
    this.byAcpId.set(acpSessionId, sessionId)
    const pending = this.pendingLive.get(acpSessionId)
    if (pending) {
      this.pendingLive.delete(acpSessionId)
      this.setLive(sessionId, pending)
    }
  }

  private setLive(sessionId: string, patch: Partial<SessionLive>): void {
    const rt = this.runtime(sessionId)
    rt.live = { ...rt.live, ...patch }
    this.deps.emit({ type: 'live', sessionId, live: rt.live })
  }

  /**
   * Plan limits are the account's, not a session's: a new report updates every session of
   * the agent, and a window that has reset is dropped until the agent reports it again.
   */
  private setRateLimits(agentId: string, limits: RateLimit[]): void {
    const slot = this.slot(agentId)
    clearTimeout(slot.rateLimitTimer)
    slot.rateLimitTimer = undefined
    slot.rateLimits = limits.filter((l) => l.resetsAt === undefined || l.resetsAt > this.now())
    for (const id of this.runtimes.keys()) {
      if (this.runOf(id) === agentId) this.setLive(id, { rateLimits: slot.rateLimits })
    }
    this.deps.emit({ type: 'rateLimits', agentId, limits: slot.rateLimits })
    const resets = slot.rateLimits.flatMap((l) => (l.resetsAt === undefined ? [] : [l.resetsAt]))
    if (resets.length > 0) {
      const delay = Math.min(Math.max(0, Math.min(...resets) - this.now()), 2 ** 31 - 1)
      slot.rateLimitTimer = setTimeout(() => this.setRateLimits(agentId, this.slot(agentId).rateLimits), delay)
    }
  }

  /**
   * Where each session's turn runs (its thread, null for main) and how many questions and approvals
   * it waits on, for a phone that connects mid-turn (SPEC → Remote and mobile). Idle sessions are left out.
   */
  activity(): Record<string, { turn: string | null | undefined; requests: number; queued: number; paused: boolean; jobs: number; forkOf?: Session['forkOf'] }> {
    const out: Record<string, { turn: string | null | undefined; requests: number; queued: number; paused: boolean; jobs: number; forkOf?: Session['forkOf'] }> = {}
    for (const [id, rt] of this.runtimes) {
      if (!rt.turn && rt.requests.size === 0 && rt.queue.items.length === 0 && rt.jobs.size === 0) continue
      // A fork thread's work shows in its parent session, in that thread (SPEC → Fork threads).
      const home = this.forkHome(id)
      out[id] = {
        turn: rt.turn ? rt.turn.threadId : undefined,
        requests: rt.requests.size,
        queued: rt.queue.items.length,
        paused: rt.queue.paused,
        jobs: rt.jobs.size,
        ...(home ? { forkOf: home } : {})
      }
    }
    return out
  }

  /** Each agent's plan limits, as `setRateLimits` keeps them. */
  rateLimits(): Record<string, RateLimit[]> {
    return Object.fromEntries([...this.agents].map(([id, slot]) => [id, slot.rateLimits]))
  }

  /**
   * Whether one of the agent's sessions has a prompt in flight, a turn running or a background job.
   * A plain agent id asks about its processes in every profile.
   */
  isAgentBusy(agentId: string): boolean {
    return this.runsOf(agentId).some((run) => this.slot(run).activePrompts > 0 || this.hasTurn(run) || this.hasBackgroundWork(run))
  }

  /** The processes an id names: itself, and for a plain agent id its processes in the other profiles too. */
  private runsOf(agentId: string): string[] {
    if (agentId.includes('@')) return [agentId]
    return [agentId, ...[...this.agents.keys()].filter((run) => run !== agentId && parseRun(run).agent === agentId)]
  }

  /** Work with no prompt in flight, which stopping the agent's process would kill. */
  private hasBackgroundWork(agentId: string): boolean {
    return [...this.runtimes].some(([id, rt]) => (rt.jobs.size > 0 || rt.turn?.auto) && this.runOf(id) === agentId)
  }

  private hasTurn(agentId: string): boolean {
    return [...this.runtimes].some(([id, rt]) => rt.turn !== undefined && this.runOf(id) === agentId)
  }

  /**
   * Stops the agent's process if no prompt is in flight and no job runs. The next request starts a
   * fresh one. A plain agent id stops its processes in every profile; true when all of them stopped.
   */
  async restartIdleAgent(agentId: string, waitForResume = false): Promise<boolean> {
    const runs = this.runsOf(agentId)
    const results = await Promise.all(runs.map((run) => this.restartIdleRun(run, waitForResume)))
    return results.every(Boolean)
  }

  private async restartIdleRun(agentId: string, waitForResume: boolean): Promise<boolean> {
    const slot = this.slot(agentId)
    const turns = (): boolean => this.hasTurn(agentId)
    if (slot.activePrompts > 0 || this.hasBackgroundWork(agentId) || (waitForResume && turns())) return false
    // A background resume must finish before disposing the connection it is loading.
    if (waitForResume) await Promise.all([...this.runtimes].filter(([id]) => this.runOf(id) === agentId)
      .map(([, rt]) => rt.attaching?.promise.catch(() => {})))
    if (slot.activePrompts > 0 || this.hasBackgroundWork(agentId) || (waitForResume && turns())) return false
    if (!slot.connection) return true
    const pending = slot.connection
    slot.connection = undefined
    slot.current = undefined
    try {
      ;(await pending).dispose()
    } catch {
      // It never started; nothing to stop.
    }
    this.detachClosed()
    return true
  }

  async dispose(): Promise<void> {
    this.flushSubagents()
    this.disposed = true
    for (const s of this.agents.values()) clearTimeout(s.rateLimitTimer)
    // The agents' processes end with Gloss, and their jobs with them.
    for (const [id, rt] of this.runtimes) {
      if (rt.scheduledContinue) {
        clearTimeout(rt.scheduledContinue.timer)
        rt.scheduledContinue = undefined
      }
      if (this.deps.store.getSession(id)) this.endJobs(id, rt, false)
    }
    const pending = [...this.agents.values()].map((s) => s.connection)
    this.agents.clear()
    for (const p of pending) {
      try {
        ;(await p)?.dispose()
      } catch {
        // Never started.
      }
    }
  }

  // Sign-in (SPEC → Authentication)

  /**
   * Runs `op` against the agent's connection. If it fails with auth_required,
   * asks the user to sign in and retries. Work the user didn't ask for (`signIn: false`)
   * never asks: being signed out of an agent is fine until the user uses it.
   */
  private async withAgent<T>(agentId: string, op: (conn: AgentConnection) => Promise<T>, signIn = true): Promise<T> {
    for (;;) {
      const conn = await this.connection(agentId)
      try {
        return await op(conn)
      } catch (err) {
        if (!isAuthRequired(err) || conn.authMethods.length === 0) throw err
        if (!signIn) throw new NotSignedInError(this.deps.getAgentConfig(agentId).name)
        const ok = await this.requestSignIn(agentId, conn)
        if (!ok) throw new SignInCancelledError()
      }
    }
  }

  private requestSignIn(agentId: string, conn: AgentConnection): Promise<boolean> {
    const slot = this.slot(agentId)
    if (!slot.signIn) {
      let resolve!: (ok: boolean) => void
      const promise = new Promise<boolean>((r) => (resolve = r))
      slot.signIn = { promise, resolve }
      this.deps.emit({
        type: 'authRequired',
        agentId,
        agentName: this.deps.getAgentConfig(agentId).name,
        methods: conn.authMethods.map(toAuthMethodInfo)
      })
    }
    return slot.signIn.promise
  }

  private settleSignIn(agentId: string, ok: boolean): void {
    const slot = this.slot(agentId)
    const pending = slot.signIn
    if (!pending) return
    slot.signIn = undefined
    pending.resolve(ok)
    this.deps.emit({ type: 'authResolved', agentId })
  }

  async signIn(agentId: string, methodId: string): Promise<{ ok: true } | { ok: false; error: string }> {
    try {
      const conn = await this.connection(agentId)
      const method = conn.authMethods.find((m) => m.id === methodId)
      if (!method) return { ok: false, error: `Unknown sign-in method ${methodId}` }

      if ('type' in method && method.type === 'terminal') {
        const base = this.deps.getAgentConfig(agentId)
        const env = { ...this.deps.agentEnv(base), ...method.env }
        // Without the installed CLI's path, an adapter falls back to a CLI Gloss doesn't bundle.
        const launch = this.deps.withCli ? await this.deps.withCli(base, env) : { config: base, env }
        const code = await this.deps.runInTerminal(launch.config.command, [...launch.config.args, ...(method.args ?? [])], launch.env)
        if (code !== 0) {
          return { ok: false, error: `Sign-in did not finish (exit code ${code ?? 'unknown'}).` }
        }
        // The running agent may have cached its signed-out state.
        await this.restartIdleAgent(agentId)
      } else {
        await conn.authenticate(methodId)
      }
      this.settleSignIn(agentId, true)
      return { ok: true }
    } catch (err) {
      return { ok: false, error: errorMessage(err) }
    }
  }

  dismissSignIn(agentId: string): void {
    this.settleSignIn(agentId, false)
  }

  // Sessions

  /** The session list: the current profile's sessions, without draft reviews. */
  listSessions(): Session[] {
    const profile = this.currentProfile()
    return this.deps.store.listSessions().filter((s) => !s.draft && (s.profile ?? DEFAULT_PROFILE_ID) === profile)
  }

  /** What the user sent, in every session, newest first and each once (SPEC → Composer → History). */
  messageHistory(): string[] {
    return this.deps.store.messageHistory()
  }

  /** Opens a local conversation immediately; agent attachment runs while the user composes. */
  startSession(cwd: string, agentId: string, worktree?: { project: string; branch: string | null }, options: StartOptions = {}): Session {
    // A chat works in the vault and is listed under Chats.
    if (!worktree && this.isChats(cwd)) return this.startSessionAt(this.chatVault(), agentId, options, cwd)
    if (options.incognito) throw new Error(ONLY_CHATS_INCOGNITO)
    return this.startSessionAt(cwd, agentId, options, worktree?.project, worktree)
  }

  private startSessionAt(cwd: string, agentId: string, options: StartOptions, project?: string, worktree?: { project: string; branch: string | null }): Session {
    const profile = this.currentProfile()
    this.deps.getAgentConfig(runId(agentId, profile))
    const id = randomUUID()
    const session: Session = {
      id, agentId, acpSessionId: `gloss-new:${id}`, cwd,
      ...(profile !== DEFAULT_PROFILE_ID ? { profile } : {}),
      title: this.untitled(cwd, project), createdAt: this.now(),
      ...(project ? { project } : {}),
      ...(options.incognito ? { incognito: true as const } : {})
    }
    this.deps.store.insertSession(session)
    this.deps.store.addProject(project ?? cwd, this.now(), profile)
    // An incognito session isn't told about the machine (SPEC → Incognito chats).
    if (worktree && !options.incognito) this.runtime(id).worktreeNote = worktreeNote(cwd, worktree.branch, worktree.project)
    this.deps.emit({ type: 'session', session })
    void this.resume(id)
    return session
  }

  /** `review`: a review session (SPEC → Review sessions), with its title. It starts as a draft. */
  async createSession(cwd: string, agentId: string, review?: ReviewRange & { title: string }, project?: string): Promise<Session> {
    const id = randomUUID()
    const servers = this.mcpServers(id, cwd)
    const profile = this.currentProfile()
    const run = runId(agentId, profile)
    let conn!: AgentConnection
    let mode!: ModeState
    const res = await this.withAgent(run, async (c) => {
      conn = c
      const created = await c.newSession(cwd, this.sessionMeta(run, 'new', review !== undefined ? 'review' : project && this.isChats(project) ? 'chat' : undefined), servers)
      mode = await this.applyMode(run, cwd, {}, c, created.sessionId, created.modes)
      return created
    })
    const session: Session = {
      id,
      agentId,
      ...(profile !== DEFAULT_PROFILE_ID ? { profile } : {}),
      acpSessionId: res.sessionId,
      cwd,
      title: review?.title ?? this.untitled(cwd, project),
      // The agent would title a review after the first pass's prompt.
      ...(review
        ? { titleSet: true as const, review: { baseRef: review.baseRef, ...(review.headRef ? { headRef: review.headRef } : {}) }, draft: true as const }
        : {}),
      createdAt: this.now(),
      ...(project && !samePath(project, cwd) ? { project } : {})
    }
    this.deps.store.insertSession(session)
    if (mode.saved.mode !== undefined || mode.saved.autoApprove !== undefined) this.deps.store.updateSession(session.id, mode.saved)
    this.deps.store.addProject(session.project ?? cwd, this.now(), profile)
    this.register(session.acpSessionId, session.id)
    this.runtime(session.id).attachedTo = conn
    this.runtime(session.id).mcpFingerprint = JSON.stringify(servers)
    const created = this.session(session.id)
    this.deps.emit({ type: 'session', session: created })
    await this.attached(session.id, conn, res.configOptions, mode)
    return created
  }

  /**
   * Opens a review of the project's branch (SPEC → Review sessions): a draft, listed once
   * something is sent in it. Without a `range` it shows the project's draft again if it
   * has one, else compares the working tree with the merge base of the branch's open pull
   * request's base, else of the default branch; **New review** passes the range of the
   * review it replaces. A project keeps one draft: a new one replaces it. `project`: the
   * project folder, when `cwd` is one of its worktrees (SPEC → Worktrees → Reviews).
   */
  async createReview(cwd: string, agentId: string, range?: ReviewRange, project?: string): Promise<Session> {
    const home = project ?? cwd
    this.refuseChats(home, 'Chats have no reviews.')
    const drafts = (): Session[] => this.deps.store.listSessions().filter((s) => s.draft && samePath(s.project ?? s.cwd, home))
    const kept = range === undefined ? drafts().find((s) => s.agentId === agentId && samePath(s.cwd, cwd)) : undefined
    if (kept && Boolean(perforceRange(kept.review!.baseRef)) === (this.deps.versionControl?.(home) === 'perforce')) {
      const old = perforceRange(kept.review!.baseRef)
      if (!old || old.client === (await this.p4.workspace(cwd)).client) return kept
    }
    if (range ? perforceRange(range.baseRef) : this.deps.versionControl?.(home) === 'perforce') {
      if (range?.headRef !== undefined) throw new Error('Perforce reviews compare workspace files with have revisions.')
      const w = await this.p4.workspace(cwd)
      const baseRef = range?.baseRef ?? perforceRef(w.client)
      const diff = await this.p4.diff(cwd, baseRef)
      const change = perforceRange(baseRef)!.change
      const session = await this.createSession(cwd, agentId, { baseRef, title: `Review: ${change === 'workspace' ? w.client : perforceLabel(change)}` }, project)
      for (const old of drafts()) if (old.id !== session.id) await this.discardDraft(old.id)
      this.runtime(session.id).rangeNote = rangeNote(diff)
      return session
    }
    const found = await this.git.pullRequest(cwd)
    const pr = found && (found.state === 'open' || found.state === 'draft') && found.baseRef ? found : null
    const prBase = pr && (await this.git.pullRequestBase(cwd, pr.baseRef, range === undefined))
    const baseRef = range?.baseRef ?? (prBase || (await this.git.defaultBranch(cwd, range === undefined)))
    if (!baseRef) throw new Error('A review needs a git repository with a default branch (origin/HEAD, main or master).')
    const headRef = range?.headRef
    const diff = await this.readDiff(cwd, baseRef, headRef ?? null)
    const branch = await this.git.currentBranch(cwd)
    const ofPr = pr && reviewsPr({ baseRef, headRef }, prBase) ? pr : null
    const title = ofPr ? `Review: #${ofPr.number} ${ofPr.title}` : `Review: ${branch ?? folderName(cwd)}`
    const session = await this.createSession(cwd, agentId, { baseRef, ...(headRef ? { headRef } : {}), title }, project)
    for (const old of drafts()) if (old.id !== session.id) await this.discardDraft(old.id)
    // Whatever is sent first, the agent learns what is under review.
    this.runtime(session.id).rangeNote = rangeNote(diff)
    return session
  }

  /** Tracks only file locations associated with edits, for the bounded status check. */
  private recordEditedPaths(sessionId: string, update: acp.ToolCall | acp.ToolCallUpdate): void {
    const rt = this.runtime(sessionId)
    const kind = update.kind ?? this.deps.store.getToolCall(sessionId, update.toolCallId)?.kind
    if (kind === 'edit' || kind === 'delete' || kind === 'move') {
      for (const location of update.locations ?? []) rt.editedPaths?.add(location.path)
    }
    for (const content of update.content ?? []) if (content.type === 'diff') rt.editedPaths?.add(content.path)
  }

  async notOpened(sessionId: string): Promise<number | null> {
    const session = this.session(sessionId)
    try { return await this.p4.notOpened(session.cwd, [...(this.runtime(sessionId).editedPaths ?? [])]) } catch { return null }
  }

  private readDiff(cwd: string, baseRef: string, head: string | null): Promise<ReviewDiff> {
    if (perforceRange(baseRef)) {
      if (head !== null) throw new Error('Perforce reviews compare workspace files with have revisions.')
      return this.p4.diff(cwd, baseRef)
    }
    return this.git.readDiff(cwd, baseRef, head)
  }

  async runReview(sessionId: string): Promise<void> {
    const { session, review } = this.reviewOf(sessionId)
    const diff = await this.readDiff(session.cwd, review.baseRef, review.headRef ?? null)
    if (perforceRange(review.baseRef)) {
      this.runtime(sessionId).rangeNote = undefined
      this.send(sessionId, firstPassPrompt(diff), null).catch((err: unknown) => this.notice(sessionId, null, `Couldn't start the review: ${errorMessage(err)}`))
      return
    }
    const found = await this.git.pullRequest(session.cwd).catch(() => null)
    const pr = found && (found.state === 'open' || found.state === 'draft') && found.baseRef ? found : null
    const prBase = pr && (await this.git.pullRequestBase(session.cwd, pr.baseRef, false))
    const ofPr = pr && reviewsPr(review, prBase) ? pr : null
    // The prompt names the diff itself.
    this.runtime(sessionId).rangeNote = undefined
    // Turn errors arrive as turnEnd events.
    this.send(sessionId, firstPassPrompt(diff, ofPr?.number), null).catch((err: unknown) =>
      this.notice(sessionId, null, `Couldn't start the review: ${errorMessage(err)}`)
    )
  }

  /** Drops a draft review: its row, and its agent session (which has no transcript yet). */
  private async discardDraft(sessionId: string): Promise<void> {
    const session = this.session(sessionId)
    const conn = this.runtime(sessionId).attachedTo
    this.withdrawRequests(sessionId)
    this.deps.store.deleteSession(sessionId)
    this.runtimes.delete(sessionId)
    this.byAcpId.delete(session.acpSessionId)
    this.deps.emit({ type: 'sessionDeleted', sessionId })
    if (conn?.canCloseSessions) await conn.closeSession(session.acpSessionId).catch(() => {})
  }

  /** The first message in a draft review lists it. */
  private listDraft(sessionId: string): void {
    if (!this.deps.store.getSession(sessionId)?.draft) return
    this.deps.emit({ type: 'session', session: this.deps.store.updateSession(sessionId, { draft: false }) })
  }

  /** A review session's range. */
  private reviewOf(sessionId: string): { session: Session; review: ReviewRange } {
    const session = this.session(sessionId)
    if (!session.review) throw new Error('Only a review session has a diff.')
    return { session, review: session.review }
  }

  /** The diff a review session shows, read now. */
  reviewDiff(sessionId: string): Promise<ReviewDiff> {
    const { session, review } = this.reviewOf(sessionId)
    return this.readDiff(session.cwd, review.baseRef, review.headRef ?? null)
  }

  /** Where a file of a review session's diff is in the working tree, to open it outside Gloss. */
  reviewFilePath(sessionId: string, path: string): Promise<string> {
    const { session, review } = this.reviewOf(sessionId)
    return perforceRange(review.baseRef) ? this.p4.filePath(session.cwd, path, review.baseRef) : workingFilePath(session.cwd, path)
  }

  /** A file of a review session's diff on its new side, for showing the lines around its hunks. */
  reviewFile(sessionId: string, path: string): Promise<string[] | null> {
    const { session, review } = this.reviewOf(sessionId)
    return perforceRange(review.baseRef) ? this.p4.file(session.cwd, path, review.baseRef) : this.git.readFile(session.cwd, path, review.headRef ?? null)
  }

  /**
   * What a review's dropdowns offer (SPEC → Review sessions → What is reviewed): the
   * default branch, the open pull request's base and the session's own base branch to
   * take the merge base with, and the branch's recent commits.
   */
  async reviewRefs(sessionId: string): Promise<ReviewRefs> {
    const { session, review } = this.reviewOf(sessionId)
    const { cwd } = session
    if (perforceRange(review.baseRef)) return this.p4.refs(cwd, review.baseRef)
    const pr = await this.git.pullRequest(cwd).catch(() => null)
    const branch = await this.git.defaultBranch(cwd)
    const prBase = pr && (pr.state === 'open' || pr.state === 'draft') && pr.baseRef ? await this.git.pullRequestBase(cwd, pr.baseRef, false) : null
    const defaultBase = prBase ?? branch
    // The default first.
    const candidates = [defaultBase, branch, prBase, isCommitId(review.baseRef) ? null : review.baseRef]
    const bases: ReviewRefs['bases'] = []
    for (const ref of new Set(candidates.filter((r): r is string => r !== null))) {
      const sha = await this.git.mergeBase(cwd, ref)
      if (sha) bases.push({ ref, sha })
    }
    const since = bases.find((b) => b.ref === branch)?.sha ?? bases[0]?.sha ?? null
    return { bases, commits: await this.git.commits(cwd, since), repoUrl: await this.git.repoUrl(cwd), defaultBase }
  }

  /**
   * Changes what a review compares. The agent is told at the start of the next message.
   * Rejects a ref that doesn't name a commit. Resolves with the new diff.
   */
  async setReviewRange(sessionId: string, range: ReviewRange): Promise<ReviewDiff> {
    const { session } = this.reviewOf(sessionId)
    const original = perforceRange(session.review!.baseRef)
    const next = perforceRange(range.baseRef)
    if (Boolean(original) !== Boolean(next) || (original && next && original.client !== next.client)) throw new Error('A review cannot change version control or client.')
    for (const ref of [range.baseRef, range.headRef]) {
      if (ref !== undefined && (ref === '' || ref.startsWith('-'))) throw new Error(`Not a commit: ${ref}`)
    }
    const diff = await this.readDiff(session.cwd, range.baseRef, range.headRef ?? null)
    if (!this.deps.store.getSession(sessionId)) throw new Error(`Unknown session ${sessionId}`)
    const updated = this.deps.store.updateSession(sessionId, { review: range })
    this.runtime(sessionId).rangeNote = rangeNote(diff)
    this.deps.emit({ type: 'session', session: updated })
    return diff
  }

  /**
   * Opens a line thread for each finding the agent listed in its answers since
   * `sinceSeq` that has none yet (SPEC → Review sessions → First pass). Findings on
   * lines the diff doesn't show stay in the message, which lists them.
   */
  private async openFindings(sessionId: string, sinceSeq: number): Promise<void> {
    const { store } = this.deps
    const session = store.getSession(sessionId)
    if (!session?.review) return
    const found = store
      .listMessages(sessionId)
      .filter((m) => m.role === 'agent' && m.threadId === null && m.seq > sinceSeq)
      .flatMap((m) => findingsBlocks(m.text).flatMap((b) => b.findings))
    if (found.length === 0) return
    let diff: ReviewDiff
    try {
      diff = await this.readDiff(session.cwd, session.review.baseRef, session.review.headRef ?? null)
    } catch (err) {
      this.notice(sessionId, null, `Couldn't read the diff to open the agent's findings: ${errorMessage(err)}`)
      return
    }
    if (!store.getSession(sessionId)) return
    const threads = store.listThreads(sessionId)
    for (const f of found) {
      if (findingThread(f, threads)) continue
      const file = diff.files.find((x) => x.path === f.file)
      const lines = file ? linesOf(file, f.side, f.start, f.end) : null
      if (!lines) continue
      const thread: Thread = {
        id: randomUUID(),
        sessionId,
        anchorMessageId: null,
        anchor: { kind: 'line', file: f.file, side: f.side, start: f.start, end: f.end, text: lines.join('\n'), lines },
        finding: { severity: f.severity, title: f.title, body: f.body },
        createdAt: this.now()
      }
      store.insertThread(thread)
      threads.push(thread)
      this.deps.emit({ type: 'thread', thread })
    }
    this.deps.emit({ type: 'session', session: this.session(sessionId) })
  }

  /**
   * Imports one of the agent's sessions: a Gloss session whose log is built from the
   * session/load replay. The agent doesn't say when it was made, so `listedAt` (its
   * updatedAt in the listing) stands in, keeping its place in the session list.
   */
  async importSession(
    cwd: string,
    agentId: string,
    acpSessionId: string,
    title: string,
    listedAt?: string,
    /** The project folder, when `cwd` is one of its worktrees. */
    project?: string
  ): Promise<Session> {
    const existing = this.deps.store.getSessionByAcpId(agentId, acpSessionId)
    if (existing) return existing
    const listed = listedAt ? Date.parse(listedAt) : NaN
    const profile = this.currentProfile()
    const run = runId(agentId, profile)
    const session: Session = {
      id: randomUUID(),
      agentId,
      ...(profile !== DEFAULT_PROFILE_ID ? { profile } : {}),
      acpSessionId,
      cwd,
      title: title.trim() || this.untitled(cwd, project),
      createdAt: Number.isFinite(listed) ? listed : this.now(),
      ...(project && !samePath(project, cwd) ? { project } : {})
    }
    const { store } = this.deps
    store.insertSession(session)
    this.byAcpId.set(acpSessionId, session.id)
    const rt = this.runtime(session.id)
    try {
      await this.withAgent(run, async (conn) => {
        if (!conn.canLoadSession) {
          throw new Error(
            `${this.deps.getAgentConfig(run).name} can't resume its sessions, so they can't be opened here.`
          )
        }
        // The load's replay is synced into the empty log.
        rt.importing = true
        try {
          await this.attach(session.id, conn)
        } catch (err) {
          if (!isResourceNotFound(err)) throw err
          // Listed but not loadable: a leftover of a deleted session (Claude Code
          // can rewrite a transcript's metadata after its delete). Remove it.
          if (conn.canDeleteSessions) await this.deleteAgentSession(conn, run, acpSessionId).catch(() => {})
          throw new Error('That session has no conversation left (it was probably deleted), so it was removed.', {
            cause: err
          })
        }
      })
    } catch (err) {
      store.deleteSession(session.id)
      this.runtimes.delete(session.id)
      this.byAcpId.delete(acpSessionId)
      throw err
    } finally {
      rt.importing = undefined
    }
    store.addProject(session.project ?? cwd, this.now(), profile)
    const imported = this.session(session.id)
    this.deps.emit({ type: 'session', session: imported })
    return imported
  }

  /**
   * Its log and threads. Resumes it on the agent in the background, or checks it for changes made elsewhere.
   * `images: false` leaves sent images' data out (`deferred`): windows load each as they show it (SPEC → Performance).
   */
  openSession(id: string, options: { images?: boolean } = {}): SessionView {
    const session = this.session(id)
    if (session.forkOf) throw new Error("A fork thread's session opens as its thread.")
    const rt = this.runtime(id)
    if (!rt.attachedTo) void this.resume(id)
    else void this.refreshSession(id)
    const { store } = this.deps
    const threads = store.listThreads(id)
    // A fork thread's log is in its own session, after what it inherited (SPEC → Fork threads).
    const forks = threads.flatMap((t) => (t.fork ? [{ threadId: t.id, sessionId: t.fork.sessionId }] : []))
    const own = <T extends { sessionId: string; threadId: string | null }>(items: T[], threadId: string): T[] =>
      items.filter((x) => x.threadId === threadId).map((x) => ({ ...x, sessionId: id }))
    return {
      session,
      messages: [...store.listMessages(id, options), ...forks.flatMap((f) => own(store.listMessages(f.sessionId, options), f.threadId))],
      toolCalls: [...store.listToolCalls(id), ...forks.flatMap((f) => own(store.listToolCalls(f.sessionId), f.threadId))],
      plans: [...store.listPlans(id), ...forks.flatMap((f) => own(store.listPlans(f.sessionId), f.threadId))],
      threads,
      turn: rt.turn ? { threadId: rt.turn.threadId } : null,
      queue: rt.queue,
      live: rt.live,
      requests: [...rt.requests.values()].map((r) => r.request),
      background: this.jobThreads(rt),
      scheduledContinue: this.scheduledContinueView(rt),
      forks: forks.map((f): ForkView => {
        const fork = this.runtimes.get(f.sessionId)
        return {
          ...f,
          running: !!fork?.turn,
          background: (fork?.jobs.size ?? 0) > 0,
          queue: fork?.queue ?? { items: [], paused: false },
          live: fork?.live ?? emptyLive(),
          requests: fork ? [...fork.requests.values()].map((r) => r.request) : [],
          scheduledContinue: fork ? this.scheduledContinueView(fork) : null
        }
      })
    }
  }

  /** A sent image's data (base64), for a view that got it deferred. */
  imageData(messageId: string, index: number): string {
    const data = this.deps.store.imageData(messageId, index)
    if (data === undefined) throw new Error('That image is no longer there.')
    return data
  }

  /** Resumes a fork thread's session when its thread is shown, so the status line has its model and usage. */
  openFork(id: string): void {
    if (!this.session(id).forkOf) throw new Error('Not a fork thread.')
    if (!this.runtime(id).attachedTo) void this.resume(id)
    else void this.refreshSession(id)
  }

  /** Resumes the session on the agent so the status line has its model, commands and usage. */
  private async resume(id: string): Promise<void> {
    const session = this.session(id)
    try {
      await this.withAgent(this.run(session), (conn) => this.attach(id, conn))
    } catch (err) {
      if (this.disposed || err instanceof SignInCancelledError || err instanceof SessionGoneError) return
      if (!this.deps.store.getSession(id)) return
      this.notice(id, null, `Couldn't resume the session on the agent: ${errorMessage(err)}`)
    }
  }

  /**
   * Reloads a session that is running on the agent if its saved history changed
   * elsewhere (SPEC → Shared sessions). For opening it and the window regaining focus.
   */
  async refreshSession(id: string): Promise<void> {
    const rt = this.runtimes.get(id)
    if (rt?.rewinding || rt?.resetting) return
    // A load in progress gets the latest history; then check again.
    await rt?.attaching?.promise.catch(() => {})
    const conn = rt?.attachedTo
    if (!rt || !conn || rt.turn || rt.attaching || this.disposed) return
    try {
      await this.attach(id, conn)
      await this.ensureFresh(id, conn, () => !rt.turn)
    } catch (err) {
      if (this.disposed || err instanceof SignInCancelledError || err instanceof SessionGoneError) return
      if (!this.deps.store.getSession(id)) return
      this.notice(id, null, `Couldn't reload the session from the agent: ${errorMessage(err)}`)
    }
  }

  /**
   * Closes the session on the agent and loads it again, which starts it afresh from its saved
   * history and stops its background jobs. The conversation stays (SPEC → Projects and sessions).
   */
  async restartSession(id: string): Promise<void> {
    const session = this.session(id)
    if (session.forkOf) throw new Error("A fork thread's session can't be restarted on its own.")
    const rt = this.runtime(id)
    await rt.attaching?.promise.catch(() => {})
    if (rt.turn || rt.rewinding || rt.resetting) throw new Error('The agent is working. Stop the turn before restarting the session.')
    this.clearScheduledContinue(id)
    const conn = rt.attachedTo
    if (!conn) {
      // Not running on the agent, so there's nothing to close.
      await this.resume(id)
      return
    }
    if (!conn.canCloseSessions || !conn.canLoadSession) throw new Error("This agent can't restart a session.")
    this.setLive(id, { attached: false })
    await this.reattach(id, conn)
    this.drain(id)
  }

  /**
   * Turns a chat's incognito on or off (SPEC → Incognito chats) and restarts it on the agent,
   * which takes it with its new tools, instructions and MCP servers. The conversation stays,
   * and so does what the agent read before: turning it on doesn't make the agent forget.
   * Turning it off works anywhere, for a session made incognito before only chats could be.
   */
  async setIncognito(id: string, on: boolean): Promise<Session> {
    const session = this.session(id)
    if (session.forkOf) throw new Error("A fork thread is incognito when its session is.")
    if ((session.incognito === true) === on) return session
    if (on && !(session.project && this.isChats(session.project))) throw new Error(ONLY_CHATS_INCOGNITO)
    const rt = this.runtime(id)
    await rt.attaching?.promise.catch(() => {})
    if (rt.turn || rt.rewinding || rt.resetting) throw new Error('The agent is working. Stop the turn before switching incognito.')
    const conn = rt.attachedTo
    if (conn && (!conn.canCloseSessions || !conn.canLoadSession)) throw new Error("This agent can't restart a session, so incognito can't be switched.")
    const updated = this.deps.store.updateSession(id, { incognito: on })
    this.deps.emit({ type: 'session', session: updated })
    try {
      await this.restartSession(id)
    } catch (err) {
      const reverted = this.deps.store.updateSession(id, { incognito: !on })
      this.deps.emit({ type: 'session', session: reverted })
      throw err
    }
    return this.session(id)
  }

  renameSession(id: string, title: string): Session {
    this.session(id)
    const trimmed = title.replace(/\s+/g, ' ').trim()
    if (!trimmed) throw new Error('A session needs a title.')
    const session = this.deps.store.updateSession(id, { title: trimmed.slice(0, 200), titleSet: true })
    this.deps.emit({ type: 'session', session })
    return session
  }

  /**
   * Deletes the session from the DB and the agent's own copy (session/delete,
   * when advertised). Returns a warning if the agent's copy couldn't be deleted.
   */
  async deleteSession(id: string, options: { keepWorktree?: boolean } = {}): Promise<string | null> {
    const session = this.session(id)
    if (session.forkOf) throw new Error("A fork thread's session goes with its thread.")
    this.endJobs(id, this.runtime(id))
    const rt = this.runtime(id)
    this.clearScheduledContinue(id)
    if (rt.rewinding || rt.resetting) throw new Error('Wait for conversation reset or rewind to finish.')
    if (rt.turn) await this.cancel(id)
    let warning: string | null = null
    try {
      if (!session.acpSessionId.startsWith('gloss-new:')) await this.withAgent(this.run(session), async (conn) => {
        if (conn.canDeleteSessions) await this.deleteAgentSession(conn, this.run(session), session.acpSessionId)
      })
    } catch (err) {
      // A session that never had a message may have no copy on the agent's side
      // (Claude Code writes its transcript on the first prompt): nothing was lost.
      if (this.deps.store.countUserMessages(id) > 0) {
        warning = `Deleted from Gloss, but the agent couldn't delete its own copy: ${errorMessage(err)}`
      }
    }
    this.withdrawRequests(id)
    const forks = this.deps.store.listForks(id)
    this.deps.store.deleteSession(id)
    this.runtimes.delete(id)
    this.byAcpId.delete(session.acpSessionId)
    this.deps.emit({ type: 'sessionDeleted', sessionId: id })
    await this.discardForks(forks)
    if (!options.keepWorktree) await this.collectWorktree(session)
    return warning
  }

  /**
   * A deleted profile (SPEC → Profiles → Deleting a profile): drops its sessions and projects from
   * Gloss and stops its agent processes. The transcripts go with the profile's folders, which the
   * caller deletes afterwards; an agent's own folder that a native account used is left alone.
   */
  async forgetProfile(profile: string): Promise<void> {
    for (const session of this.deps.store.listSessions({ forks: true })) {
      if ((session.profile ?? DEFAULT_PROFILE_ID) !== profile) continue
      const rt = this.runtime(session.id)
      this.endJobs(session.id, rt)
      this.clearScheduledContinue(session.id)
      if (rt.turn) await this.cancel(session.id).catch(() => {})
      this.withdrawRequests(session.id)
      this.deps.store.deleteSession(session.id)
      this.runtimes.delete(session.id)
      this.byAcpId.delete(session.acpSessionId)
      this.deps.emit({ type: 'sessionDeleted', sessionId: session.id })
    }
    for (const project of this.deps.store.listProjects()) if (project.profile === profile) this.deps.store.removeProject(project.path)
    for (const [run, slot] of [...this.agents]) {
      if (parseRun(run).profile !== profile) continue
      this.agents.delete(run)
      clearTimeout(slot.rateLimitTimer)
      try {
        ;(await slot.connection)?.dispose()
      } catch {
        // Never started.
      }
    }
    this.detachClosed()
  }

  /**
   * The switch note (SPEC → Profiles): a grey line in each conversation of the agent process whose
   * account changed, where its next turn will go out on the new account.
   */
  noteAccountSwitch(run: string, accountName: string): void {
    for (const session of this.deps.store.listSessions()) {
      if (session.draft || this.run(session) !== run || this.deps.store.countUserMessages(session.id) === 0) continue
      this.deps.emit({ type: 'notice', sessionId: session.id, threadId: null, text: `Now on ${accountName}` })
    }
  }

  /** session/delete, remembering the id so a copy the agent lists again stays hidden (see agentSessions). */
  private deleteAgentSession(conn: AgentConnection, run: string, acpSessionId: string): Promise<void> {
    this.deps.store.addDeletedAgentSession(parseRun(run).agent, acpSessionId)
    return conn.deleteSession(acpSessionId)
  }

  /**
   * `/clear`: replaces the session's agent session with a fresh one, in place.
   * The old one is deleted, the agent's copy too (session/delete, when advertised),
   * along with the session's messages, tool calls, threads and queue.
   */
  async clearSession(id: string): Promise<void> {
    if (this.session(id).forkOf) throw new Error("/clear doesn't work in a fork thread. Clear the main conversation instead.")
    const rt = this.runtime(id)
    if (rt.resetting || rt.rewinding) throw new Error('Wait for conversation reset to finish.')
    rt.resetting = true
    try { await this.doClearSession(id) }
    finally { rt.resetting = false }
  }

  private async doClearSession(id: string): Promise<void> {
    let session = this.session(id)
    const servers = this.mcpServers(id, session.cwd, this.incognito(session))
    const rt = this.runtime(id)
    if (rt.rewinding) throw new Error('Wait for conversation reset or rewind to finish.')
    if (rt.turn) throw new Error('Cancel the running turn before clearing the session.')
    this.clearScheduledContinue(id)
    // A resume in progress would attach the old agent session after this.
    await rt.attaching?.promise.catch(() => {})
    let conn!: AgentConnection
    let mode!: ModeState
    const res = await this.withAgent(this.run(session), async (c) => {
      conn = c
      const created = await c.newSession(session.cwd, this.sessionMeta(this.run(session), 'new', this.instructionKind(session), this.incognito(session)), servers)
      // The fresh conversation keeps the session's mode.
      mode = await this.applyMode(this.run(session), session.cwd, session, c, created.sessionId, created.modes, this.incognito(session))
      return created
    })
    if (rt.rewinding) throw new Error('Wait for conversation reset or rewind to finish.')
    if (rt.turn) throw new Error('Cancel the running turn before clearing the session.')

    const old = session.acpSessionId
    const hadMessages = this.deps.store.countUserMessages(id) > 0
    this.byAcpId.delete(old)
    const forks = this.deps.store.listForks(id)
    this.deps.store.clearLog(id)
    this.dropGoneForks(forks)
    session = this.deps.store.updateSession(id, { acpSessionId: res.sessionId, syncedAt: null })
    this.register(session.acpSessionId, id)
    rt.attachedTo = conn
    rt.mcpFingerprint = JSON.stringify(servers)
    rt.failures?.clear()
    this.setQueue(id, { items: [], paused: false })
    this.setLive(id, { usage: null })
    session = this.saveMode(id, mode)
    this.deps.emit({ type: 'session', session })
    this.deps.emit({ type: 'sessionCleared', sessionId: id })
    await this.attached(id, conn, res.configOptions, mode)

    if (conn.canDeleteSessions) {
      try {
        await this.deleteAgentSession(conn, this.run(session), old)
      } catch (err) {
        // Claude Code writes its transcript on the first prompt: an unused session has nothing to delete.
        if (hadMessages) this.notice(id, null, `Cleared, but the agent couldn't delete the old conversation: ${errorMessage(err)}`)
      }
    }
  }

  /**
   * The user messages a rewind can go back to (SPEC → Rewind), newest first. Not steered
   * messages: the agents fork between turns. In a conversation an older Gloss rewound by
   * resending its transcript, not the messages before that or the one that carried it:
   * the agent's own history doesn't have them.
   */
  rewindPoints(id: string): RewindPoint[] {
    const session = this.session(id)
    if (session.forkOf) throw new Error("A fork thread can't be rewound.")
    if (!canRewind(session.agentId)) throw new Error(`${this.deps.getAgentConfig(this.run(session)).name} doesn't support rewind.`)
    const messages = this.deps.store.listMessages(id)
    const eligible = new Set(this.rewindable(id, messages).map((m) => m.id))
    return messages.flatMap((m, index) => eligible.has(m.id)
      ? [{ id: m.id, text: m.text.slice(0, 500), threadId: m.threadId, createdAt: m.createdAt, laterMessages: messages.length - index - 1, sessionTitle: session.title, outcome: m.outcome }]
      : []).reverse()
  }

  private rewindable(id: string, messages: Message[]): Message[] {
    const { store } = this.deps
    const prefix = store.rewindState(id)?.prefixEntries ?? 0
    const users = messages.filter((m) => m.role === 'user' && !m.steered)
    if (!prefix) return users
    const seqs = [...messages.map((m) => m.seq), ...store.listToolCalls(id).map((t) => t.messageSeq), ...store.listPlans(id).map((p) => p.seq)].sort((a, b) => a - b)
    const end = seqs[prefix] ?? Infinity
    return users.filter((m) => m.seq >= end).slice(1)
  }

  /**
   * Rewinds the conversation to before a user message (SPEC → Rewind): the agent forks
   * its own session at the end of the turn before it, and the log drops the message and
   * everything after it. Nothing changes until the fork exists; loading it is left to
   * the next attach.
   */
  async rewindSession(id: string, messageId: string): Promise<void> {
    const original = this.session(id)
    if (original.forkOf) throw new Error("A fork thread can't be rewound.")
    const rt = this.runtime(id)
    if (!canRewind(original.agentId)) throw new Error(`${this.deps.getAgentConfig(this.run(original)).name} doesn't support rewind.`)
    if (rt.rewinding || rt.resetting || rt.turn || rt.queue.items.length) throw new Error('Finish or cancel the running turn and clear queued messages before rewinding.')
    this.clearScheduledContinue(id)
    rt.rewinding = true
    try {
      await rt.attaching?.promise.catch(() => {})
      const findTarget = (): Message | undefined => this.rewindable(id, this.deps.store.listMessages(id)).find((m) => m.id === messageId)
      if (!findTarget()) throw new Error('That rewind point no longer exists.')
      const forkId = await this.withAgent(this.run(original), (conn) => this.forkBefore(id, conn, messageId))
      const target = findTarget()
      const session = this.deps.store.getSession(id)
      if (!target || !session) {
        if (forkId) await this.discardFork(this.run(original), forkId)
        throw new Error('That rewind point no longer exists.')
      }
      const forks = this.deps.store.listForks(id)
      this.deps.store.transaction(() => {
        this.deps.store.truncateLog(id, target.seq, target.createdAt)
        // Nothing kept: the next attach starts a new agent session.
        this.deps.store.updateSession(id, { acpSessionId: forkId ?? `gloss-new:${randomUUID()}`, syncedAt: null })
        this.deps.store.addDeletedAgentSession(original.agentId, session.acpSessionId)
      })
      this.dropGoneForks(forks)
      const conn = rt.attachedTo
      this.byAcpId.delete(session.acpSessionId)
      rt.attachedTo = undefined
      rt.mcpFingerprint = undefined
      rt.failures?.clear()
      this.withdrawRequests(id)
      this.setLive(id, { usage: null, attached: false })
      this.endJobs(id, rt)
      this.deps.emit({ type: 'session', session: this.session(id) })
      this.deps.emit({ type: 'sessionRewound', sessionId: id })
      if (conn?.canCloseSessions) void conn.closeSession(session.acpSessionId).catch(() => {})
    } finally { rt.rewinding = false }
  }

  /**
   * Forks the session's agent copy before the user message `messageId`. Returns the
   * fork's id, or null when the message starts the agent's history.
   */
  private async forkBefore(id: string, conn: AgentConnection, messageId: string): Promise<string | null> {
    // After a rewind the log still has the source's ids until the fork's replay.
    if (this.runtime(id).attachedTo !== conn) await this.attach(id, conn)
    // Undefined when a message it needs has no agent id yet (one sent live); a replay gives it one.
    const forkPoint = (): (() => Promise<string | null>) | null | undefined => {
      const session = this.session(id)
      const messages = this.deps.store.listMessages(id)
      const index = messages.findIndex((m) => m.id === messageId)
      if (index < 0) throw new Error('That rewind point no longer exists.')
      if (session.agentId === 'claude') {
        const uuid = messages[index].acpMessageId
        if (!uuid) return undefined
        // The profile's account folder holds the transcript (SPEC → Profiles → On disk).
        const configDir = this.deps.agentEnv(this.deps.getAgentConfig(this.run(session))).CLAUDE_CONFIG_DIR
        return () => (this.deps.forkClaude ?? forkClaude)(session.acpSessionId, session.cwd, uuid, configDir)
      }
      // Codex forks whole turns, keeping the turn of the item it's given: name one of the
      // turn before. Steered messages are part of their turn.
      const before = messages.slice(0, index)
      const prompt = before.findLastIndex((m) => m.role === 'user' && !m.steered)
      if (prompt < 0) return null
      const item = before.slice(prompt + 1).findLast((m) => m.role === 'agent' && m.acpMessageId)?.acpMessageId ?? before[prompt].acpMessageId
      return item ? () => conn.forkSession(session.acpSessionId, session.cwd, item, this.mcpServers(id, session.cwd, this.incognito(session)), this.sessionMeta(this.run(session), 'load', this.instructionKind(session), this.incognito(session))) : undefined
    }
    let point = forkPoint()
    if (point === undefined) {
      await this.reload(id, conn)
      point = forkPoint()
    }
    if (point === undefined) throw new Error("Couldn't find that message in the agent's history.")
    return point ? point() : null
  }

  /** Replays the session's agent copy into the log. */
  private async reload(id: string, conn: AgentConnection): Promise<void> {
    // Claude's adapter replays a session it holds without restarting it.
    await this.reattach(id, conn, this.session(id).agentId !== 'claude' && conn.canCloseSessions)
  }

  /** Discards the forks whose threads went with the messages they hung off. */
  private dropGoneForks(forks: Session[]): void {
    const gone = forks.filter((f) => !this.deps.store.getSession(f.id))
    if (gone.length > 0) void this.discardForks(gone)
  }

  /**
   * Stops fork threads' sessions whose threads are gone (or are going with their
   * session) and deletes them, with the agent's copies.
   */
  private async discardForks(forks: Session[]): Promise<void> {
    for (const fork of forks) {
      if (this.deps.store.getSession(fork.id)) this.deps.store.deleteSession(fork.id)
      const rt = this.runtimes.get(fork.id)
      this.runtimes.delete(fork.id)
      this.byAcpId.delete(fork.acpSessionId)
      this.forkHomes.delete(fork.id)
      if (rt) {
        for (const r of rt.requests.values()) r.settle(null)
        rt.requests.clear()
        if (rt.turn) rt.turn.cancelled = true
        if (rt.turn && rt.attachedTo) await rt.attachedTo.cancel(fork.acpSessionId).catch(() => {})
      }
      await this.discardFork(this.run(fork), fork.acpSessionId)
    }
  }

  /** Removes a fork a rewind ended up not using. */
  private async discardFork(agentId: string, forkId: string): Promise<void> {
    try {
      await this.withAgent(agentId, async (conn) => {
        if (conn.canCloseSessions) await conn.closeSession(forkId).catch(() => {})
        if (conn.canDeleteSessions) await this.deleteAgentSession(conn, agentId, forkId)
      })
    } catch (err) {
      console.warn('[gloss] could not delete an unused fork:', errorMessage(err))
    }
  }

  /** Picks the session's model or effort via the agent's config option, and saves it on the session. */
  async setChoice(id: string, kind: 'model' | 'effort', value: string): Promise<void> {
    const session = this.session(id)
    await this.withAgent(this.run(session), async (conn) => {
      const acpSessionId = await this.attach(id, conn)
      const choice = this.runtime(id).live[kind]
      if (!choice) throw new Error(`The agent doesn't offer a choice of ${kind}.`)
      const res = await conn.setConfigOption(acpSessionId, choice.configId, value)
      let choices = configChoices(res.configOptions)
      // A new model can leave the effort at "default" (its levels differ): pin a level again.
      if (kind === 'model') choices = await this.settleEffort(conn, acpSessionId, choices, session.effort)
      this.setLive(id, choices)
    })
    const updated = this.deps.store.updateSession(id, { [kind]: value })
    this.deps.emit({ type: 'session', session: updated })
  }

  /** Switches the session's permission mode (session/set_mode) and saves it on the session (SPEC → Permission modes). */
  async setMode(id: string, modeId: string): Promise<void> {
    const session = this.session(id)
    await this.withAgent(this.run(session), async (conn) => {
      const acpSessionId = await this.attach(id, conn)
      const modes = this.runtime(id).live.modes
      if (!modes?.options.some((o) => o.value === modeId)) throw new Error(`The agent doesn't offer the mode "${modeId}".`)
      await conn.setMode(acpSessionId, modeId)
      this.modeChanged(id, modeId)
    })
  }

  /** Turns Gloss's own approval of permission requests on or off, for an agent without a bypass mode. */
  setAutoApprove(id: string, on: boolean): void {
    this.session(id)
    const live = this.runtime(id).live
    if (live.modes?.bypass) throw new Error('This agent has a bypass mode: pick it instead.')
    const updated = this.deps.store.updateSession(id, { autoApprove: on })
    this.deps.emit({ type: 'session', session: updated })
    this.setLive(id, { autoApprove: on })
  }

  /** The session is now in `modeId` (picked in Gloss, or switched by the agent): save it and show it. */
  private modeChanged(id: string, modeId: string): void {
    const rt = this.runtimes.get(id)
    const session = this.deps.store.getSession(id)
    if (!rt || !session) return
    if (session.mode !== modeId) {
      const updated = this.deps.store.updateSession(id, { mode: modeId })
      this.deps.emit({ type: 'session', session: updated })
    }
    const modes = rt.live.modes
    if (!modes) return
    this.setLive(id, {
      modes: { ...modes, current: modeId },
      autoApprove: modes.bypass ? modeId === modes.bypass : session.autoApprove === true
    })
  }

  // Worktrees (SPEC → Worktrees)

  private get worktreeGit(): WorktreeGit {
    return this.deps.worktreeGit ?? WORKTREE_GIT
  }

  private get worktreeRoot(): string {
    return this.deps.worktreeRoot ?? join(homedir(), '.gloss', 'worktrees')
  }

  /** Drops a repository's folder under Gloss's worktree root once its last worktree is gone. Never anything else. */
  private tidyWorktreeRoot(path: string): void {
    const parent = dirname(path)
    if (!samePath(dirname(parent), this.worktreeRoot)) return
    try {
      if (readdirSync(parent).length === 0) rmdirSync(parent)
    } catch {
      // Already gone, or in use: harmless.
    }
  }

  /**
   * Starts a session in a new worktree of `project`: a new branch and folder from the
   * project's base branch, then its setup command, while messages sent meanwhile wait.
   * Rejects if git can't create it (nothing is created then).
   */
  async startWorktreeSession(project: string, agentId: string, options: StartOptions = {}): Promise<Session> {
    this.refuseChats(project, 'Chats have no worktrees.')
    if (options.incognito) throw new Error(ONLY_CHATS_INCOGNITO)
    if (this.deps.versionControl?.(project) === 'perforce') throw new Error('Worktrees require Git.')
    this.deps.getAgentConfig(agentId)
    const settings = this.deps.worktreeSettings?.(project) ?? {}
    const prefix = branchPrefix(settings.branchPrefix)
    const created = await this.worktreeGit.create(project, this.worktreeRoot, settings.base, prefix)
    this.deps.store.addWorktree({ path: created.path, project, branch: created.branch, createdAt: this.now() })
    const session = this.startSession(created.path, agentId, { project, branch: created.branch }, options)
    this.runtime(session.id).branchToRename = { project, path: created.path, branch: created.branch, prefix }
    this.deps.emit({ type: 'worktrees', project })
    const setup = settings.setup?.trim()
    if (setup) void this.runSetup(session.id, setup)
    return session
  }

  /**
   * Renames a new worktree's generated branch after the session's first message (SPEC →
   * Worktrees), before the note naming it goes out. Messages sent meanwhile wait; if git
   * can't rename it, the generated name stays.
   */
  private async renameBranch(sessionId: string, text: string): Promise<void> {
    const rt = this.runtime(sessionId)
    const tree = rt.branchToRename!
    rt.branchToRename = undefined
    const slug = branchSlug(text)
    if (!slug) return
    rt.renamingBranch = true
    try {
      const branch = await this.worktreeGit.rename(tree.path, tree.branch, tree.prefix, slug)
      if (branch === tree.branch) return
      this.deps.store.setWorktreeBranch(tree.path, branch)
      if (rt.worktreeNote) rt.worktreeNote = worktreeNote(tree.path, branch, tree.project)
      this.deps.emit({ type: 'worktrees', project: tree.project })
    } catch (err) {
      console.warn(`[gloss] could not rename ${tree.branch}: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      rt.renamingBranch = false
    }
  }

  /** Starts a session in one of the project's existing worktrees (or the project folder itself). */
  async startSessionIn(project: string, path: string, agentId: string, options: StartOptions = {}): Promise<Session> {
    if (this.isChats(project)) return this.startSession(project, agentId, undefined, options)
    if (this.deps.versionControl?.(project) === 'perforce' && !samePath(project, path)) throw new Error('Worktrees require Git.')
    if (samePath(project, path)) return this.startSession(project, agentId, undefined, options)
    const entry = (await this.worktreeGit.list(project)).find((e) => !e.main && samePath(e.path, path))
    if (!entry) throw new Error(`${path} isn't a worktree of this project.`)
    return this.startSession(entry.path, agentId, { project, branch: entry.branch }, options)
  }

  /**
   * Runs a new worktree's setup command, shown as a command in the session's log. Messages
   * wait for it; if it fails they stay queued, paused, so nothing runs on a broken checkout
   * unless the user sends them.
   */
  private async runSetup(sessionId: string, command: string): Promise<void> {
    const { store } = this.deps
    const session = this.session(sessionId)
    const rt = this.runtime(sessionId)
    rt.settingUp = true
    const running: ToolCall = {
      id: `gloss-setup:${randomUUID()}`,
      sessionId,
      messageSeq: store.nextSeq(sessionId),
      threadId: null,
      title: command,
      kind: 'execute',
      status: 'in_progress'
    }
    store.upsertToolCall(running)
    this.deps.emit({ type: 'toolCall', toolCall: running })
    let result: { output: string; exitCode: number | null }
    try {
      result = await this.worktreeGit.setup(session.cwd, command)
    } catch (err) {
      result = { output: errorMessage(err), exitCode: null }
    }
    if (this.runtimes.get(sessionId) !== rt || !store.getSession(sessionId)) return
    rt.settingUp = false
    const ok = result.exitCode === 0
    const output = result.output.trim()
    const done: ToolCall = {
      ...running,
      status: ok ? 'completed' : 'failed',
      ...(output ? { content: [{ type: 'content', content: { type: 'text', text: `\`\`\`console\n${output}\n\`\`\`` } }] } : {})
    }
    store.upsertToolCall(done)
    this.deps.emit({ type: 'toolCall', toolCall: done })
    if (!ok) {
      this.notice(sessionId, null, `The worktree's setup command failed (${result.exitCode === null ? 'it didn\'t run' : `exit code ${result.exitCode}`}). Ask the agent to fix it, or send the waiting message anyway.`)
      if (rt.queue.items.length > 0) this.setQueue(sessionId, { ...rt.queue, paused: true })
    }
    this.drain(sessionId)
  }

  /** The project folder and its worktrees, with what each holds (SPEC → Worktrees screen). */
  async listProjectWorktrees(project: string): Promise<Worktree[]> {
    // Chats have no worktrees, and their folder isn't a repository (SPEC → Chats).
    if (this.isChats(project)) return []
    if (this.deps.versionControl?.(project) === 'perforce') return [{ path: project, branch: null, main: true }]
    const entries = await this.worktreeGit.list(project)
    return Promise.all(entries.map(async (e): Promise<Worktree> => {
      const work = await this.worktreeGit.unfinished(e.path, e.branch).catch(() => null)
      return {
        path: e.path,
        branch: e.branch,
        ...(e.main ? { main: true as const } : {}),
        ...(work
          ? { work: { uncommitted: work.uncommitted, unpushed: work.unpushed, unfinished: hasUnfinishedWork(work),
              pr: work.pr ? { number: work.pr.number, state: work.pr.state, url: work.pr.url } : null } }
          : {})
      }
    }))
  }

  /**
   * Removes a worktree of `project` (never the project folder): its sessions as Delete
   * does, then its folder and branch. The caller has asked the user if anything was at stake.
   */
  async removeProjectWorktree(project: string, path: string): Promise<string | null> {
    if (this.deps.versionControl?.(project) === 'perforce') throw new Error('Worktrees require Git.')
    const entry = (await this.worktreeGit.list(project)).find((e) => samePath(e.path, path))
    if (!entry || entry.main) throw new Error(`${path} isn't a worktree of this project.`)
    const warnings: string[] = []
    for (const s of this.deps.store.listSessions()) {
      if (!samePath(s.cwd, entry.path)) continue
      const warning = await this.deleteSession(s.id, { keepWorktree: true })
      if (warning) warnings.push(`${s.title}: ${warning}`)
    }
    await this.worktreeGit.remove(project, entry.path, entry.branch)
    this.tidyWorktreeRoot(entry.path)
    this.forgetWorktree(project, entry.path)
    return warnings.length > 0 ? warnings.join('\n') : null
  }

  private forgetWorktree(project: string, path: string): void {
    for (const w of this.deps.store.listWorktrees()) if (samePath(w.path, path)) this.deps.store.deleteWorktree(w.path)
    const place = this.deps.worktreeSettings?.(project).place
    if (place && place !== 'folder' && place !== 'worktree' && samePath(place, path)) this.deps.placeRemoved?.(project)
    this.deps.emit({ type: 'worktrees', project })
  }

  /**
   * After a session is deleted: a worktree Gloss made goes too once its last session is
   * gone, unless it holds unfinished work or is where New session starts.
   */
  private async collectWorktree(session: Session): Promise<void> {
    const project = session.project
    if (!project) return
    if (this.deps.versionControl?.(project) === 'perforce') return
    const managed = this.deps.store.listWorktrees().find((w) => samePath(w.path, session.cwd))
    if (!managed) return this.deps.emit({ type: 'worktrees', project })
    if (this.deps.store.listSessions().some((s) => samePath(s.cwd, session.cwd))) return this.deps.emit({ type: 'worktrees', project })
    const place = this.deps.worktreeSettings?.(project).place
    if (place && samePath(place, session.cwd)) return this.deps.emit({ type: 'worktrees', project })
    try {
      const entry = (await this.worktreeGit.list(project)).find((e) => !e.main && samePath(e.path, session.cwd))
      if (!entry) {
        this.deps.store.deleteWorktree(managed.path)
        return this.deps.emit({ type: 'worktrees', project })
      }
      if (hasUnfinishedWork(await this.worktreeGit.unfinished(entry.path, entry.branch))) return this.deps.emit({ type: 'worktrees', project })
      await this.worktreeGit.remove(project, entry.path, entry.branch)
      this.tidyWorktreeRoot(entry.path)
      this.forgetWorktree(project, entry.path)
    } catch {
      // Left in place: it shows on the Worktrees screen, where it can be removed.
      this.deps.emit({ type: 'worktrees', project })
    }
  }

  // Projects

  /** The current profile's folders opened in Gloss and folders of its sessions, by name, so the order never shifts with use. */
  listProjects(): Project[] {
    const profile = this.currentProfile()
    const dated = [
      ...this.deps.store.listSessions().filter((s) => (s.profile ?? DEFAULT_PROFILE_ID) === profile).map((s) => ({ path: s.project ?? s.cwd, at: s.createdAt })),
      ...this.deps.store.listProjects().filter((p) => p.profile === profile).map((p) => ({ path: p.path, at: p.addedAt }))
    ].sort((a, b) => b.at - a.at)
    // The most recent spelling of a folder wins.
    const projects: Project[] = []
    for (const { path } of dated) {
      if (!this.isChats(path) && !projects.some((p) => samePath(p.path, path))) projects.push(projectAt(path))
    }
    projects.sort(
      (a, b) =>
        a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }) ||
        a.path.localeCompare(b.path, undefined, { sensitivity: 'base', numeric: true })
    )
    // Chats is always there, first.
    const chats = this.deps.chats
    if (chats) {
      const vault = chats.vault()
      projects.unshift({ path: chats.root, name: CHATS_NAME, where: vault ? folderName(vault) : 'Chats folder missing', chats: { vault } })
    }
    return projects
  }

  addProject(path: string): Project {
    if (this.isChats(path)) return this.listProjects()[0]
    const known = this.listProjects().find((p) => samePath(p.path, path))
    const owner = this.projectProfile(path)
    if (owner && owner !== this.currentProfile()) throw new ProjectInOtherProfileError(owner, known?.path ?? path)
    this.deps.store.addProject(known?.path ?? path, this.now(), this.currentProfile())
    return known ?? projectAt(path)
  }

  /** The profile a folder is a project of, if any: a folder belongs to one profile (SPEC → Profiles). */
  projectProfile(path: string): string | undefined {
    const row = this.deps.store.listProjects().find((p) => samePath(p.path, path))
    if (row) return row.profile
    const session = this.deps.store.listSessions().find((s) => samePath(s.project ?? s.cwd, path))
    return session ? session.profile ?? DEFAULT_PROFILE_ID : undefined
  }

  /**
   * Deletes a project: each of its Gloss sessions as deleteSession does (the
   * agent's copy too), then the project itself. The agent's sessions Gloss never
   * imported are left alone, unless `folder`: then those of `agents` are deleted too,
   * and the folder and the worktrees Gloss made for it go to the trash.
   * Returns warnings for what couldn't be deleted.
   */
  async deleteProject(path: string, options: { folder?: boolean; agents?: string[] } = {}): Promise<string | null> {
    this.refuseChats(path, "Chats can't be deleted; delete chats one by one.")
    const trash = this.deps.trash
    if (options.folder) {
      if (!trash) throw new Error("This Gloss can't move folders to the trash.")
      if (samePath(dirname(path), path) || samePath(path, homedir())) throw new Error(`Gloss won't move ${path} to the trash.`)
    }
    const warnings: string[] = []
    // With the folder: the agent's sessions Gloss never opened go too (in its worktrees as well).
    if (options.folder) {
      for (const agentId of new Set(options.agents ?? [])) {
        try {
          const listed = await this.agentSessions(path, agentId)
          if (listed.length === 0) continue
          await this.withAgent(runId(agentId, this.currentProfile()), async (conn) => {
            if (!conn.canDeleteSessions) {
              warnings.push(`${this.agentName(agentId)} can't delete its sessions: ${listed.length} kept.`)
              return
            }
            for (const s of listed) {
              await this.deleteAgentSession(conn, runId(agentId, this.currentProfile()), s.acpSessionId).catch((err) => {
                warnings.push(`${s.title}: the agent couldn't delete it: ${errorMessage(err)}`)
              })
            }
          })
        } catch (err) {
          warnings.push(`${this.agentName(agentId)}'s sessions that were never opened in Gloss were kept: ${errorMessage(err)}`)
        }
      }
    }
    for (const s of this.deps.store.listSessions()) {
      if (!samePath(s.project ?? s.cwd, path)) continue
      const warning = await this.deleteSession(s.id, { keepWorktree: options.folder })
      if (warning) warnings.push(`${s.title}: ${warning}`)
    }
    for (const p of this.deps.store.listProjects()) {
      if (samePath(p.path, path)) this.deps.store.removeProject(p.path)
    }
    if (options.folder && trash) {
      // Worktrees Gloss made for the project would be left pointing at a repository that's gone.
      for (const w of this.deps.store.listWorktrees()) {
        if (!samePath(w.project, path)) continue
        try {
          if (existsSync(w.path)) await trash(w.path)
          this.tidyWorktreeRoot(w.path)
          this.forgetWorktree(path, w.path)
        } catch (err) {
          warnings.push(`Couldn't move the worktree ${w.path} to the trash: ${errorMessage(err)}`)
        }
      }
      try {
        if (existsSync(path)) await trash(path)
      } catch (err) {
        warnings.push(`Couldn't move ${path} to the trash: ${errorMessage(err)}`)
      }
    }
    return warnings.length > 0 ? warnings.join('\n') : null
  }

  /** The agent's display name, or its id when its config is gone (a removed custom agent). */
  private agentName(agentId: string): string {
    try {
      return this.deps.getAgentConfig(agentId).name
    } catch {
      return agentId
    }
  }

  /**
   * The agent's sessions in `cwd` that Gloss has no record of (session/list, when
   * advertised). Gloss's own sessions there take the agent's title unless renamed in Gloss.
   */
  async agentSessions(cwd: string, agentId: string, signIn = false): Promise<AgentSession[]> {
    // Chats list the agent's sessions in the vault (SPEC → Chats), which has no worktrees.
    const chats = this.isChats(cwd)
    const folder = chats ? this.deps.chats?.vault() : cwd
    if (!folder) return []
    const deleted = new Set(this.deps.store.listDeletedAgentSessions(agentId))
    const run = runId(agentId, this.currentProfile())
    // An agent the profile doesn't have has nothing to list here.
    if (this.deps.hasAgent && !this.deps.hasAgent(run)) return []
    // Antigravity lists every folder's sessions whatever `cwd` asks for: keep that folder's.
    const all = this.deps.getAgentConfig(run).listsAllSessions === true
    const list = async (conn: AgentConnection, dir: string): Promise<acp.SessionInfo[]> =>
      (await conn.listSessions(dir)).filter((s) => !all || (!!s.cwd && samePath(s.cwd, dir)))
    const listed = await this.withAgent(run, async (conn) => {
      if (!conn.canListSessions) return []
      // Claude lists a worktree's sessions under the project folder too (with their own
      // cwd); Codex only under the worktree's folder. Ask for each, once per session.
      const sessions = (await list(conn, folder)).map((s) => (chats ? { ...s, cwd: s.cwd || folder } : s))
      const worktrees = (chats || this.deps.versionControl?.(cwd) === 'perforce' ? [] : await this.worktreeGit.list(cwd).catch(() => [])).filter((e) => !e.main)
      for (const w of worktrees) {
        const more = await list(conn, w.path).catch(() => [])
        for (const s of more) if (!sessions.some((x) => x.sessionId === s.sessionId)) sessions.push({ ...s, cwd: s.cwd || w.path })
      }
      // Claude Code's process can rewrite a transcript's metadata after its
      // delete, bringing the session back without its conversation. Delete it again.
      for (const s of sessions) {
        if (deleted.has(s.sessionId) && conn.canDeleteSessions) void conn.deleteSession(s.sessionId).catch(() => {})
      }
      return sessions
    }, signIn)
    const { store } = this.deps
    const mine = new Map(
      store
        .listSessions({ forks: true })
        .filter((s) => s.agentId === agentId)
        .map((s) => [s.acpSessionId, s])
    )
    for (const s of listed) {
      const session = mine.get(s.sessionId)
      const title = withoutWorktreeNote(s.title ?? '').replace(/\s+/g, ' ').trim().slice(0, 200)
      if (session && !session.titleSet && title && title !== session.title) {
        this.deps.emit({ type: 'session', session: store.updateSession(session.id, { title }) })
      }
    }
    const known = new Set([...deleted, ...mine.keys()])
    return listed
      .filter((s) => !known.has(s.sessionId))
      .map((s) => ({
        acpSessionId: s.sessionId,
        title: withoutWorktreeNote(s.title ?? '').trim() || 'Untitled session',
        ...(s.updatedAt ? { updatedAt: s.updatedAt } : {}),
        ...(s.cwd && !samePath(s.cwd, cwd) ? { cwd: s.cwd } : {})
      }))
      .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''))
  }

  // Threads

  /** `anchorMessageId` is null for a line anchor, which only a review session has. */
  createThread(sessionId: string, anchorMessageId: string | null, anchor: Anchor): Thread {
    const session = this.session(sessionId)
    anchor = this.checkAnchor(session, anchorMessageId, anchor)
    const existing = this.threadOn(sessionId, anchorMessageId, anchor)
    if (existing) return existing

    const thread: Thread = {
      id: randomUUID(),
      sessionId,
      anchorMessageId,
      anchor,
      createdAt: this.now()
    }
    this.deps.store.insertThread(thread)
    this.deps.emit({ type: 'thread', thread })
    if (anchor.kind === 'line') this.deps.emit({ type: 'session', session: this.session(sessionId) })
    return thread
  }

  /**
   * Creates a fork thread (SPEC → Fork threads): a thread that runs in its own session, a
   * fork of this one as it is now (a running turn's part so far included). An existing
   * thread on the anchor is returned as it is.
   */
  async createForkThread(sessionId: string, anchorMessageId: string | null, anchor: Anchor): Promise<Thread> {
    let session = this.session(sessionId)
    if (session.forkOf) throw new Error("A fork thread's replies can't be forked.")
    const name = this.deps.getAgentConfig(this.run(session)).name
    if (!canFork(session.agentId)) throw new Error(`${name} can't fork sessions.`)
    anchor = this.checkAnchor(session, anchorMessageId, anchor)
    const existing = this.threadOn(sessionId, anchorMessageId, anchor)
    if (existing) return existing
    const rt = this.runtime(sessionId)
    if (rt.rewinding || rt.resetting) throw new Error('Wait for conversation reset or rewind to finish.')

    const forkSessionId = randomUUID()
    const forkId = await this.withAgent(this.run(session), async (conn) => {
      if (rt.attachedTo !== conn) await this.attach(sessionId, conn)
      session = this.session(sessionId)
      if (session.acpSessionId.startsWith('gloss-')) throw new Error(`${name} has nothing to fork yet.`)
      return conn.forkSession(session.acpSessionId, session.cwd, null, this.mcpServers(forkSessionId, session.cwd, this.incognito(session)), this.sessionMeta(this.run(session), 'load', this.instructionKind(session), this.incognito(session)))
    })
    const again = this.threadOn(sessionId, anchorMessageId, anchor)
    if (!this.deps.store.getSession(sessionId) || again) {
      await this.discardFork(this.run(session), forkId)
      if (again) return again
      throw new SessionGoneError()
    }
    const thread: Thread = { id: randomUUID(), sessionId, anchorMessageId, anchor, createdAt: this.now() }
    const fork: Session = {
      id: forkSessionId,
      agentId: session.agentId,
      acpSessionId: forkId,
      cwd: session.cwd,
      title: session.title,
      createdAt: this.now(),
      ...(session.project ? { project: session.project } : {}),
      ...(session.profile ? { profile: session.profile } : {}),
      forkOf: { sessionId, threadId: thread.id }
    }
    this.deps.store.transaction(() => {
      this.deps.store.insertThread(thread)
      this.deps.store.insertSession(fork)
      // It starts with the parent's picks; from then on they are its own.
      const { model, effort, mode, autoApprove } = session
      this.deps.store.updateSession(fork.id, { model, effort, mode, autoApprove })
    })
    const created: Thread = { ...thread, fork: { sessionId: fork.id } }
    this.deps.emit({ type: 'thread', thread: created })
    if (anchor.kind === 'line') this.deps.emit({ type: 'session', session: this.session(sessionId) })
    return created
  }

  /** The thread already on this anchor, if any. */
  private threadOn(sessionId: string, anchorMessageId: string | null, anchor: Anchor): Thread | undefined {
    return this.deps.store
      .listThreads(sessionId)
      .find((t) => t.anchorMessageId === anchorMessageId && sameAnchor(t.anchor, anchor))
  }

  /** Checks that a thread can hang off the anchor in the session; returns it as stored. */
  private checkAnchor(session: Session, anchorMessageId: string | null, anchor: Anchor): Anchor {
    const sessionId = session.id
    if (anchor.kind === 'line') {
      if (!session.review || anchorMessageId !== null) throw new Error('Only a review session has threads on diff lines.')
    } else if (anchor.kind === 'pin') {
      const message = anchorMessageId === null ? undefined : this.deps.store.getMessage(anchorMessageId)
      if (!message || message.sessionId !== sessionId || message.role !== 'user') {
        throw new Error('A pin thread must be anchored to a message you sent in this session.')
      }
      anchor = pinAnchor(message.attachments ?? [], anchor.image, anchor.pin)
    } else {
      const message = anchorMessageId === null ? undefined : this.deps.store.getMessage(anchorMessageId)
      if (!message || message.sessionId !== sessionId || message.role !== 'agent') {
        throw new Error('Threads can only be anchored to an agent message in this session.')
      }
    }
    const valid =
      anchor.kind === 'pin'
        ? true
        : anchor.kind === 'listItem'
        ? anchor.path.length > 0 && anchor.path.every((i) => Number.isInteger(i) && i >= 0)
        : anchor.kind === 'selection'
          ? Number.isInteger(anchor.start) && Number.isInteger(anchor.end) && anchor.start < anchor.end
          : typeof anchor.file === 'string' &&
            anchor.file.trim() !== '' &&
            (anchor.side === 'old' || anchor.side === 'new') &&
            Number.isInteger(anchor.start) &&
            Number.isInteger(anchor.end) &&
            anchor.start >= 1 &&
            anchor.end >= anchor.start &&
            Array.isArray(anchor.lines) &&
            anchor.lines.length === anchor.end - anchor.start + 1 &&
            anchor.lines.every((l) => typeof l === 'string')
    if (!valid || typeof anchor.text !== 'string' || anchor.text.trim() === '') {
      throw new Error('Invalid thread anchor.')
    }
    return normalizeAnchor(anchor)
  }

  /** Resolves a review thread, or reopens it (SPEC → Review sessions → Resolve). */
  resolveThread(sessionId: string, threadId: string, resolved: boolean): Thread {
    const thread = this.deps.store.getThread(threadId)
    if (!thread || thread.sessionId !== sessionId) throw new Error(`Unknown thread ${threadId}`)
    if (thread.anchor.kind !== 'line') throw new Error('Only threads on diff lines can be resolved.')
    const at = resolved ? this.now() : null
    this.deps.store.setThreadResolved(threadId, at)
    const updated: Thread = { ...thread }
    if (at === null) delete updated.resolvedAt
    else updated.resolvedAt = at
    this.deps.emit({ type: 'thread', thread: updated })
    this.deps.emit({ type: 'session', session: this.session(sessionId) })
    return updated
  }

  private notice(sessionId: string, threadId: string | null, text: string): void {
    this.deps.emit({ type: 'notice', sessionId, threadId, text })
  }

  /** Makes the session's ACP session live on `conn`. Concurrent callers share one attach. */
  private attach(sessionId: string, conn: AgentConnection): Promise<string> {
    if (this.disposed || !this.deps.store.getSession(sessionId)) return Promise.reject(new SessionGoneError())
    const rt = this.runtime(sessionId)
    if (rt.attaching?.conn === conn) return rt.attaching.promise
    if (rt.attachedTo === conn) {
      const session = this.session(sessionId)
      const servers = this.mcpServers(sessionId, session.cwd, this.incognito(session))
      if (rt.mcpFingerprint !== JSON.stringify(servers) && (!rt.turn || rt.turn.unsent) && rt.jobs.size === 0) {
        conn.validateMcp(servers)
        if (!conn.canCloseSessions || !conn.canLoadSession) {
          return Promise.reject(new Error('MCP settings changed. Restart Gloss to apply them for this agent.'))
        }
        return this.reattach(sessionId, conn)
      }
      return Promise.resolve(session.acpSessionId)
    }
    const promise = this.doAttach(sessionId, conn).finally(() => {
      if (rt.attaching?.promise === promise) rt.attaching = undefined
    })
    rt.attaching = { conn, promise }
    return promise
  }

  /**
   * session/load, syncing the log from its replay (SPEC → Shared sessions). An
   * agent that can't load keeps display history and requires a new conversation.
   */
  private async doAttach(sessionId: string, conn: AgentConnection): Promise<string> {
    const rt = this.runtime(sessionId)
    const session = this.session(sessionId)
    const servers = this.mcpServers(sessionId, session.cwd, this.incognito(session))
    conn.validateMcp(servers)
    if (session.acpSessionId.startsWith('gloss-new:')) return this.replaceAgentSession(sessionId, conn, false)
    if (session.acpSessionId.startsWith('gloss-rewind:')) return this.replaceAgentSession(sessionId, conn, false)
    if (!conn.canLoadSession && this.deps.store.rewindState(sessionId)?.context) return this.replaceAgentSession(sessionId, conn, false)
    if (!conn.canLoadSession) throw new Error('This agent cannot resume previous sessions. The conversation is preserved here. Create a new conversation to continue with this agent.')

    // The agent's last change, before the load changes it: the time of what the replay adds.
    const before = await this.agentUpdatedAt(conn, session).catch(() => undefined)
    rt.loading = true
    rt.replay = []
    rt.replaySubagents = new Map()
    this.byAcpId.set(session.acpSessionId, session.id)
    let loaded: acp.LoadSessionResponse | undefined
    let replay: acp.SessionUpdate[]
    let replayedSubagents: Map<string, SubagentEntry>
    try {
      loaded = await conn.loadSession(session.acpSessionId, session.cwd, this.sessionMeta(this.run(session), 'load', this.instructionKind(session), this.incognito(session)), servers)
    } catch (err) {
      if (isSessionInUse(err)) throw new Error('This session is open in Codex. Quit Codex to continue here.', { cause: err })
      if (isAuthRequired(err) || rt.importing) throw err
      if (!isResourceNotFound(err)) {
        console.error(`[gloss] session/load failed for ${sessionId}:`, errorMessage(err))
        throw new Error(`The agent couldn't resume it: ${errorMessage(err)}`, { cause: err })
      }
      // Deleted outside Gloss. A session that never had a message has no saved
      // history (Claude Code writes none until the first prompt): nothing is lost.
      if (!this.deps.store.rewindState(sessionId)?.context && this.deps.store.countUserMessages(sessionId) > (rt.turn?.unsent ? 1 : 0)) {
        this.removeDeletedOutside(sessionId)
        throw new SessionGoneError()
      }
    } finally {
      rt.loading = false
      replay = rt.replay ?? []
      rt.replay = undefined
      replayedSubagents = rt.replaySubagents ?? new Map()
      rt.replaySubagents = undefined
    }
    if (!loaded) return this.replaceAgentSession(sessionId, conn, false)

    const at = before ? Date.parse(before) : NaN
    this.sync(sessionId, replay, Number.isFinite(at) ? at : this.now())
    this.syncSubagents(sessionId, replayedSubagents)
    const mode = await this.applyMode(this.run(session), session.cwd, session, conn, session.acpSessionId, loaded.modes, this.incognito(session))
    rt.attachedTo = conn
    rt.mcpFingerprint = JSON.stringify(servers)
    this.saveMode(sessionId, mode)
    await this.attached(sessionId, conn, loaded.configOptions, mode)
    await this.recordSynced(sessionId, conn)
    return session.acpSessionId
  }

  /** Starts a new agent session for a Gloss session whose own can't be loaded. */
  private async replaceAgentSession(sessionId: string, conn: AgentConnection, notice: boolean): Promise<string> {
    const rt = this.runtime(sessionId)
    let session = this.session(sessionId)
    const servers = this.mcpServers(sessionId, session.cwd, this.incognito(session))
    const res = await conn.newSession(session.cwd, this.sessionMeta(this.run(session), 'new', this.instructionKind(session), this.incognito(session)), servers)
    const mode = await this.applyMode(this.run(session), session.cwd, session, conn, res.sessionId, res.modes, this.incognito(session))
    // Deleting a conversation while startup is pending must not bring it back.
    if (this.disposed || !this.deps.store.getSession(sessionId)) {
      this.pendingLive.delete(res.sessionId)
      if (conn.canCloseSessions) await conn.closeSession(res.sessionId).catch(() => {})
      if (conn.canDeleteSessions) await this.deleteAgentSession(conn, this.run(session), res.sessionId).catch(() => {})
      throw new SessionGoneError()
    }
    this.byAcpId.delete(session.acpSessionId)
    this.deps.store.updateSession(session.id, { acpSessionId: res.sessionId, syncedAt: null })
    session = this.saveMode(session.id, mode)
    this.register(session.acpSessionId, session.id)
    rt.attachedTo = conn
    rt.mcpFingerprint = JSON.stringify(servers)
    this.deps.emit({ type: 'session', session })
    await this.attached(sessionId, conn, res.configOptions, mode)
    if (notice) {
      this.notice(
        sessionId,
        rt.turn?.threadId ?? null,
        'Started a new agent session. The agent could not resume the previous one, so it does not remember the earlier messages shown here.'
      )
    }
    return session.acpSessionId
  }

  /** The agent's updatedAt for the session (session/list), if it lists sessions and has this one. */
  private async agentUpdatedAt(conn: AgentConnection, session: Session): Promise<string | undefined> {
    if (!conn.canListSessions) return undefined
    return (await conn.findSession(session.cwd, session.acpSessionId))?.updatedAt ?? undefined
  }

  /** Remembers the agent's updatedAt for the session, so a later change made elsewhere can be told apart. */
  private async recordSynced(sessionId: string, conn: AgentConnection): Promise<void> {
    const session = this.deps.store.getSession(sessionId)
    if (!session) return
    try {
      const updatedAt = await this.agentUpdatedAt(conn, session)
      if (updatedAt && updatedAt !== session.syncedAt && this.deps.store.getSession(sessionId)) {
        this.deps.store.updateSession(sessionId, { syncedAt: updatedAt })
      }
    } catch (err) {
      console.warn(`[gloss] could not list the agent's sessions:`, errorMessage(err))
    }
  }

  /**
   * Reloads the session (session/close, then session/load) if the agent's copy
   * changed since Gloss last synced it. `canReload` is checked again once the
   * agent has answered: a reload never interrupts a running prompt.
   */
  private async ensureFresh(sessionId: string, conn: AgentConnection, canReload: () => boolean): Promise<void> {
    const rt = this.runtime(sessionId)
    if (!conn.canLoadSession || !conn.canListSessions || !conn.canCloseSessions) return
    // Reloading closes the session, which would stop its jobs.
    if (rt.jobs.size > 0) return
    // A load in progress replays the latest history anyway.
    const loading = (): Promise<unknown> | undefined => (rt.attaching?.conn === conn ? rt.attaching.promise : undefined)
    if (loading()) return void (await loading())
    if (rt.attachedTo !== conn) return
    const updatedAt = await this.agentUpdatedAt(conn, this.session(sessionId))
    if (loading()) return void (await loading())
    if (!updatedAt || updatedAt === this.deps.store.getSession(sessionId)?.syncedAt) return
    if (rt.attachedTo !== conn || !canReload()) return
    this.clearScheduledContinue(sessionId)
    await this.reattach(sessionId, conn)
  }

  /**
   * session/close, then attach again. The close is needed: a session/load of a
   * session the agent holds replays the new history but keeps its running copy,
   * whose model doesn't see it.
   */
  private reattach(sessionId: string, conn: AgentConnection, close = true): Promise<string> {
    const rt = this.runtime(sessionId)
    if (rt.attaching?.conn === conn) return rt.attaching.promise
    const acpSessionId = this.session(sessionId).acpSessionId
    rt.attachedTo = undefined
    if (close) this.endJobs(sessionId, rt)
    const promise = (async () => {
      if (close) await conn.closeSession(acpSessionId)
      return this.doAttach(sessionId, conn)
    })().finally(() => {
      if (rt.attaching?.promise === promise) rt.attaching = undefined
    })
    rt.attaching = { conn, promise }
    return promise
  }

  /** Deletes a session the agent no longer has from Gloss too. */
  private removeDeletedOutside(sessionId: string): void {
    const session = this.session(sessionId)
    this.clearScheduledContinue(sessionId)
    this.withdrawRequests(sessionId)
    this.deps.store.deleteSession(sessionId)
    this.runtimes.delete(sessionId)
    this.byAcpId.delete(session.acpSessionId)
    this.deps.emit({ type: 'sessionDeleted', sessionId, deletedOutside: { title: session.title } })
  }

  /**
   * Makes the log match the agent's replay (SPEC → Shared sessions). Entries
   * new to Gloss are recorded at `at` and placed in threads by their tags.
   */
  private sync(sessionId: string, updates: acp.SessionUpdate[], at: number): void {
    const { store } = this.deps
    // A turn's message that isn't sent yet stays last.
    const unsent = this.runtime(sessionId).turn?.unsent
    const messages = store.listMessages(sessionId)
    const cached: CachedEntry[] = [
      ...messages.filter((m) => m.id !== unsent).map((message): CachedEntry => ({ type: 'message', message })),
      ...store.listToolCalls(sessionId).map((toolCall): CachedEntry => ({ type: 'toolCall', toolCall })),
      ...store.listPlans(sessionId).map((plan): CachedEntry => ({ type: 'plan', plan }))
    ].sort((a, b) => seqOf(a) - seqOf(b))
    const prefix = this.deps.store.rewindState(sessionId)?.prefixEntries ?? 0
    const { log, removed } = matchReplay(cached.slice(prefix), parseReplay(updates))
    log.unshift(...cached.slice(0, prefix).map((entry) => ({ cached: entry })))
    const last = messages.find((m) => m.id === unsent)
    if (last) log.push({ cached: { type: 'message', message: last } })

    const changed =
      removed.length > 0 ||
      log.some((item, i) => {
        if (!item.cached) return true
        if (seqOf(item.cached) !== i) return true
        const r = item.replay
        if (r?.type === 'agent' && item.cached.type === 'message') return r.text !== item.cached.message.text
        if (r?.type === 'user' && item.cached.type === 'message') return newUserId(item.cached.message, r)
        if (r?.type === 'tool' && item.cached.type === 'toolCall') return toolStatus(item.cached.toolCall, r.toolCall) !== null
        return false
      })
    if (!changed) return

    const forks = store.listForks(sessionId)
    // A fork's session has its thread's messages, after what it inherited (SPEC → Fork threads).
    const home = this.forkHome(sessionId)
    store.transaction(() => {
      for (const c of removed) {
        // Threads anchored on a removed message go with it.
        if (c.type === 'message') store.deleteMessage(c.message.id)
        else if (c.type === 'toolCall') store.deleteToolCall(sessionId, c.toolCall.id)
      }
      const threads = home ? [store.getThread(home.threadId)].filter((t): t is Thread => !!t) : store.listThreads(sessionId)
      /** Thread id → position of its latest user message, to rank threads a tag could name. */
      const active = new Map<string, number>()
      /** The thread of the latest user message: where the agent's answer goes. */
      let threadId: string | null = null
      const entries = log.map((item, i): Parameters<Store['resequence']>[1][number] => {
        const c = item.cached
        const r = item.replay
        if (c?.type === 'message') {
          if (c.message.role === 'user') {
            threadId = c.message.threadId
            if (threadId) active.set(threadId, i)
          }
          if (r?.type === 'agent' && r.text !== c.message.text) store.updateMessageText(c.message.id, r.text)
          // A fork gives retained user messages new ids, which a later rewind names.
          if (r?.type === 'user' && newUserId(c.message, r)) store.updateMessageAcpId(c.message.id, r.acpMessageId!)
          return { kind: 'message', id: c.message.id }
        }
        if (c?.type === 'toolCall') {
          const status = r?.type === 'tool' ? toolStatus(c.toolCall, r.toolCall) : null
          if (status) store.upsertToolCall({ ...c.toolCall, status })
          return { kind: 'toolCall', id: c.toolCall.id }
        }
        if (c?.type === 'plan') return { kind: 'plan', id: c.plan.id }

        const entry = r!
        if (entry.type === 'user') {
          const placed = home ? forkPlacement(entry.wire, threads, active, home.threadId) : placeUserMessage(entry.wire, threads, active)
          threadId = placed.threadId
          if (threadId) active.set(threadId, i)
          return {
            insert: (seq) =>
              store.insertMessage({
                id: randomUUID(),
                sessionId,
                seq,
                role: 'user',
                text: placed.text,
                wireText: entry.wire,
                threadId: placed.threadId,
                ...(entry.acpMessageId !== undefined ? { acpMessageId: entry.acpMessageId } : {}),
                ...(entry.attachments.length > 0 ? { attachments: entry.attachments } : {}),
                createdAt: at
              })
          }
        }
        const thread = threadId
        switch (entry.type) {
          case 'agent':
            return {
              insert: (seq) =>
                store.insertMessage({
                  id: randomUUID(),
                  sessionId,
                  seq,
                  role: 'agent',
                  text: entry.text,
                  threadId: thread,
                  ...(entry.acpMessageId !== undefined ? { acpMessageId: entry.acpMessageId } : {}),
                  createdAt: at
                })
            }
          case 'tool':
            return { insert: (seq) => store.upsertToolCall({ ...entry.toolCall, sessionId, messageSeq: seq, threadId: thread }) }
          case 'plan':
            return {
              insert: (seq) => store.upsertPlan({ id: randomUUID(), sessionId, seq, threadId: thread, entries: entry.entries })
            }
        }
      })
      store.resequence(sessionId, entries)
    })
    this.dropGoneForks(forks)
    this.deps.emit({ type: 'session', session: this.session(sessionId) })
    this.deps.emit({ type: 'sessionSynced', sessionId })
  }

  /**
   * Puts a new or resumed ACP session in its permission mode (SPEC → Permission modes):
   * the session's saved mode, else the default setting's (the agent's bypass mode, or
   * whatever the agent starts in). An agent without a bypass mode gets Gloss's
   * auto-approval instead, saved likewise. Best effort: if the switch fails, the session
   * stays in the agent's mode and its requests are shown.
   */
  private async applyMode(
    agentId: string,
    cwd: string,
    saved: Pick<Session, 'mode' | 'autoApprove'>,
    conn: AgentConnection,
    acpSessionId: string,
    modes: acp.SessionModeState | null | undefined,
    incognito = false
  ): Promise<ModeState> {
    const offered = (id: string | null | undefined): id is string => !!id && !!modes?.availableModes.some((m) => m.id === id)
    const config = this.deps.getAgentConfig(agentId)
    const bypassId = config.bypassModeId
    const bypass = offered(bypassId) ? bypassId : null
    // An incognito session of an agent that keeps its tools starts in its read-only mode, if it has
    // one, else in whatever it starts in, and Gloss doesn't approve for it. Its saved mode is kept
    // for when incognito is turned off (SPEC → Incognito chats).
    const unsealed = incognito && !config.incognito?.meta
    // Without a bypass mode, an agent may name the mode bypass means for it (Antigravity's Auto).
    const start = !bypass && offered(config.startModeId) ? config.startModeId : null
    // A worktree session takes its project's setting.
    const project = this.deps.store.listSessions().find((s) => s.project && samePath(s.cwd, cwd))?.project ?? cwd
    const setting = this.deps.permissionMode?.(project) ?? 'bypass'
    let current = modes?.currentModeId ?? null
    const readOnly = config.incognito?.modeId
    const wanted = unsealed
      ? (offered(readOnly) ? readOnly : current)
      : saved.mode ?? (setting === 'bypass' ? bypass ?? start : null)
    if (wanted !== current && offered(wanted)) {
      try {
        await conn.setMode(acpSessionId, wanted)
        current = wanted
      } catch (err) {
        console.warn(`[gloss] could not switch to mode "${wanted}":`, errorMessage(err))
      }
    }
    if (unsealed) {
      return {
        live: { modes: modes && current !== null ? { current, options: modeOptions(modes), bypass } : null, autoApprove: !!bypass && current === bypass },
        saved: {}
      }
    }
    // That mode decides what to ask, so Gloss doesn't approve on top of it.
    const autoApprove = bypass ? undefined : (saved.autoApprove ?? (setting === 'bypass' && !start))
    return {
      live: {
        modes: modes && current !== null ? { current, options: modeOptions(modes), bypass } : null,
        autoApprove: bypass ? current === bypass : autoApprove === true
      },
      saved: { ...(current !== null ? { mode: current } : {}), ...(autoApprove !== undefined ? { autoApprove } : {}) }
    }
  }

  /** Saves the session's mode, so it is re-applied when the session is resumed. */
  private saveMode(sessionId: string, mode: ModeState): Session {
    const session = this.session(sessionId)
    const patch: Pick<Session, 'mode' | 'autoApprove'> = {}
    if (mode.saved.mode !== undefined && mode.saved.mode !== session.mode) patch.mode = mode.saved.mode
    if (mode.saved.autoApprove !== undefined && mode.saved.autoApprove !== session.autoApprove) patch.autoApprove = mode.saved.autoApprove
    if (Object.keys(patch).length === 0) return session
    const updated = this.deps.store.updateSession(sessionId, patch)
    this.deps.emit({ type: 'session', session: updated })
    return updated
  }

  /** Records what the agent reported on attach, and re-applies the session's model, then its effort (whose levels depend on the model). */
  private async attached(
    sessionId: string,
    conn: AgentConnection,
    configOptions: acp.SessionConfigOption[] | null | undefined,
    mode: ModeState
  ): Promise<void> {
    const caps = conn.promptCapabilities
    let choices = configChoices(configOptions ?? [])
    const session = this.session(sessionId)
    const model = choices.model
    const wanted = session.model
    if (wanted && model && model.current !== wanted && model.options.some((o) => o.value === wanted)) {
      try {
        const res = await conn.setConfigOption(session.acpSessionId, model.configId, wanted)
        choices = configChoices(res.configOptions)
      } catch (err) {
        console.warn(`[gloss] could not set the model to "${wanted}":`, errorMessage(err))
      }
    }
    choices = await this.settleEffort(conn, session.acpSessionId, choices, session.effort)
    if (this.disposed || !this.deps.store.getSession(sessionId)) return
    this.setLive(sessionId, {
      attached: true,
      ...choices,
      ...mode.live,
      accepts: { image: caps.image === true, file: caps.embeddedContext === true },
      steering: conn.canSteer
    })
  }

  /**
   * Sets the session's effort: its own pick when the model offers it, else a concrete
   * level instead of the agent's "default" (SPEC → Status line → effort).
   */
  private async settleEffort(
    conn: AgentConnection,
    acpSessionId: string,
    choices: Pick<SessionLive, 'model' | 'effort'>,
    wanted: string | undefined
  ): Promise<Pick<SessionLive, 'model' | 'effort'>> {
    const effort = choices.effort
    const target = effort && concreteEffort(effort, wanted)
    if (!effort || !target || target === effort.current) return choices
    try {
      const res = await conn.setConfigOption(acpSessionId, effort.configId, target)
      return configChoices(res.configOptions)
    } catch (err) {
      console.warn(`[gloss] could not set the effort to "${target}":`, errorMessage(err))
      return choices
    }
  }

  // Turns

  /**
   * Sends a message, steers its active turn when supported, or queues for another thread (SPEC → Queue). Resolves
   * when the turn ends, or right away with `queued`. `fromThread`: a main-thread
   * message sent from that thread's composer (SPEC → Send to main).
   */
  async send(
    sessionId: string,
    text: string,
    threadId: string | null,
    attachments: Attachment[] = [],
    fromThread: string | null = null,
    forkSummary?: string
  ): Promise<TurnResult> {
    const session = this.session(sessionId)
    this.anchorOf(sessionId, threadId)
    if (fromThread !== null) {
      if (threadId !== null) throw new Error('Only a main-thread message can be sent from a thread.')
      this.anchorOf(sessionId, fromThread)
    }
    // A fork thread's messages go to its own session (SPEC → Fork threads).
    const fork = this.forkOfThread(sessionId, threadId)
    if (fork) return this.send(fork, text, threadId, attachments)
    if (session.forkOf && threadId !== session.forkOf.threadId) throw new Error("A fork's session only takes its thread's messages.")
    if (forkSummary === undefined && this.forkOfThread(sessionId, fromThread)) return this.sendFromFork(sessionId, text, fromThread!, attachments)
    if (isClear(text, attachments)) {
      if (session.forkOf) throw new Error("/clear doesn't work in a fork thread. Clear the main conversation instead.")
      await this.clearSession(sessionId)
      return { cleared: true }
    }
    const rt = this.runtime(sessionId)
    if (rt.rewinding || rt.resetting) throw new Error('Wait for conversation reset or rewind to finish.')
    // Manual send cancels any pending wait-and-continue and resets the consecutive auto-continue counter.
    this.clearScheduledContinue(sessionId)
    rt.autoContinueChain = undefined
    if (rt.turn || rt.settingUp || rt.renamingBranch) {
      if (rt.turn && rt.turn.threadId === threadId && rt.live.steering) {
        return this.steer(sessionId, text, threadId, attachments, fromThread, forkSummary)
      }
      this.setQueue(sessionId, {
        ...rt.queue,
        items: [
          ...rt.queue.items,
          { id: randomUUID(), threadId, text, attachments, ...(fromThread !== null ? { fromThread } : {}), ...(forkSummary !== undefined ? { forkSummary } : {}) }
        ]
      })
      return { queued: true }
    }
    return this.runTurn(sessionId, text, threadId, attachments, fromThread, undefined, forkSummary)
  }

  /** The session of the thread, when it is a fork thread of this session. */
  private forkOfThread(sessionId: string, threadId: string | null): string | null {
    if (threadId === null) return null
    const thread = this.deps.store.getThread(threadId)
    return thread?.sessionId === sessionId && thread.fork ? thread.fork.sessionId : null
  }

  /**
   * Send to main from a fork thread (SPEC → Fork threads): the main conversation hasn't
   * seen the thread, so the fork first summarizes it (since its last summary), and the
   * summary goes with the message.
   */
  private async sendFromFork(sessionId: string, text: string, threadId: string, attachments: Attachment[]): Promise<TurnResult> {
    const forkId = this.forkOfThread(sessionId, threadId)!
    const rt = this.runtime(forkId)
    if (rt.turn || rt.queue.items.length > 0) {
      throw new Error("Wait for the fork's turn to finish, or stop it, before sending to main.")
    }
    // Outside the thread (threadId null in the fork's session): the summary shows in the main conversation instead.
    const result = await this.runTurn(forkId, FORK_SUMMARY_LABEL, null, [], null, FORK_SUMMARY_PROMPT)
    if (result.error || result.stopReason !== 'end_turn') {
      throw new Error(result.error ? `The fork couldn't summarize the thread: ${result.error}` : "The fork didn't finish its summary.")
    }
    const log = this.deps.store.listMessages(forkId)
    const asked = log.findLast((m) => m.role === 'user' && m.wireText === FORK_SUMMARY_PROMPT)
    const summary = log
      .filter((m) => m.role === 'agent' && m.threadId === null && asked !== undefined && m.seq > asked.seq)
      .map((m) => m.text.trim())
      .filter(Boolean)
      .join('\n\n')
    if (!summary) throw new Error('The fork replied with an empty summary.')
    return this.send(sessionId, text, null, attachments, threadId, summary)
  }

  /**
   * Injects a message into the running turn (SPEC → Steer), in the thread the
   * turn runs in, so its reply is routed there too. When the session is idle it
   * is sent as usual; when the turn is ending or hasn't reached the agent yet, it
   * goes to the front of the queue.
   */
  async steer(
    sessionId: string,
    text: string,
    threadId: string | null,
    attachments: Attachment[] = [],
    fromThread: string | null = null,
    forkSummary?: string
  ): Promise<TurnResult> {
    this.session(sessionId)
    const fork = this.forkOfThread(sessionId, threadId)
    if (fork) return this.steer(fork, text, threadId, attachments)
    // Send to main from a fork summarizes first, which send does.
    if (isClear(text, attachments) || (forkSummary === undefined && this.forkOfThread(sessionId, fromThread))) {
      return this.send(sessionId, text, threadId, attachments, fromThread)
    }
    const wire = this.wire(sessionId, text, threadId, attachments, fromThread, forkSummary)
    const rt = this.runtime(sessionId)
    const turn = rt.turn
    if (!turn) return this.send(sessionId, text, threadId, attachments, fromThread, forkSummary)
    if (turn.threadId !== threadId) {
      throw new Error('Only the thread the agent is working in can be steered. Queue the message instead.')
    }
    const conn = rt.attachedTo
    if (conn && !conn.canSteer) throw new Error("The agent can't take a message during a turn. Queue it instead.")

    const toQueue = (): TurnResult => {
      // Nothing reached the agent: send it next.
      this.setQueue(sessionId, {
        ...rt.queue,
        items: [{ id: randomUUID(), threadId, text, attachments, ...(fromThread !== null ? { fromThread } : {}), ...(forkSummary !== undefined ? { forkSummary } : {}) }, ...rt.queue.items]
      })
      this.drain(sessionId)
      return { queued: true }
    }
    if (!conn || rt.loading || turn.cancelled) return toQueue()
    const prompt = promptBlocks(wire, attachments, conn.promptCapabilities)

    // Recorded before it is sent: the agent may start answering before it replies.
    const message: Message = {
      id: randomUUID(),
      sessionId,
      seq: this.deps.store.nextSeq(sessionId),
      role: 'user',
      text,
      wireText: wire,
      threadId,
      ...(attachments.length > 0 ? { attachments } : {}),
      steered: true,
      createdAt: this.now()
    }
    this.deps.store.insertMessage(message)
    this.told(sessionId, wire)
    this.deps.emit({ type: 'message', message })
    turn.messageIds.push(message.id)
    // The agent's answer to it starts a new message below it.
    const before = { agentMessage: turn.agentMessage, afterToolCall: turn.afterToolCall }
    turn.agentMessage = undefined
    turn.afterToolCall = false

    let outcome: SteerOutcome
    try {
      outcome = await conn.steer(this.session(sessionId).acpSessionId, prompt)
    } catch (err) {
      this.unsteer(message, turn, before)
      throw err
    }
    if (outcome === 'promptRequired') {
      this.unsteer(message, turn, before)
      return toQueue()
    }
    return { steered: true }
  }

  /** Takes back a steered message that didn't get into the turn. */
  private unsteer(message: Message, turn: Turn, before: Pick<Turn, 'agentMessage' | 'afterToolCall'>): void {
    this.deps.store.deleteMessage(message.id)
    this.deps.emit({ type: 'messageDeleted', sessionId: message.sessionId, messageId: message.id })
    turn.messageIds = turn.messageIds.filter((id) => id !== message.id)
    // Nothing was written since: keep appending to the message it interrupted.
    if (!turn.agentMessage && !turn.afterToolCall) Object.assign(turn, before)
  }

  /** What to send for a new user message (SPEC → Wire format). Call it before the message is stored. */
  private wire(
    sessionId: string,
    text: string,
    threadId: string | null,
    attachments: Attachment[],
    fromThread: string | null = null,
    forkSummary?: string
  ): string {
    const home = this.forkHome(sessionId)
    if (home) {
      // The whole session is the thread: only its first message is tagged (SPEC → Fork threads).
      const first = !this.deps.store.listMessages(sessionId).some((m) => m.role === 'user' && m.threadId === home.threadId)
      return withPins(forkWireText(text, this.anchorOf(sessionId, home.threadId)!, first), attachments)
    }
    if (forkSummary !== undefined) return withForkSummary(this.wire(sessionId, text, threadId, attachments, fromThread), forkSummary)
    const afterThread = threadId === null && (this.deps.store.lastUserMessage(sessionId)?.threadId ?? null) !== null
    const wire = withPins(wireText(text, this.anchorOf(sessionId, threadId), afterThread, this.anchorOf(sessionId, fromThread)), attachments)
    const rt = this.runtime(sessionId)
    const notes = [rt.worktreeNote, rt.rangeNote].filter((n): n is string => !!n)
    return [...notes, wire].join('\n')
  }

  /** A message was recorded: a range note it carried has been told. */
  private told(sessionId: string, wire: string): void {
    const rt = this.runtime(sessionId)
    if (rt.worktreeNote && wire.startsWith(`${rt.worktreeNote}\n`)) {
      wire = wire.slice(rt.worktreeNote.length + 1)
      rt.worktreeNote = undefined
    }
    if (rt.rangeNote && wire.startsWith(`${rt.rangeNote}\n`)) rt.rangeNote = undefined
  }

  /** The anchor of a thread in the session (for the wire tag), or null for the main thread. */
  private anchorOf(sessionId: string, threadId: string | null): Anchor | null {
    if (threadId === null) return null
    const thread = this.deps.store.getThread(threadId)
    if (!thread || (thread.sessionId !== sessionId && this.forkHome(sessionId)?.threadId !== threadId)) throw new Error(`Unknown thread ${threadId}`)
    return thread.anchor
  }

  private async runTurn(
    sessionId: string,
    text: string,
    threadId: string | null,
    attachments: Attachment[],
    fromThread: string | null = null,
    originalWire?: string,
    forkSummary?: string,
    fromAutoContinue = false
  ): Promise<TurnResult> {
    let session = this.session(sessionId)
    const rt = this.runtime(sessionId)
    if (rt.rewinding || rt.resetting) throw new Error('Wait for conversation reset or rewind to finish.')
    if (rt.turn) throw new Error('A turn is already running in this session.')
    if (rt.branchToRename && !rt.renamingBranch) await this.renameBranch(sessionId, session.titleSet ? session.title : text)
    const seed = this.deps.store.rewindState(sessionId)?.context
    const wire = originalWire ?? `${seed?.text ?? ''}${this.wire(sessionId, text, threadId, attachments, fromThread, forkSummary)}`
    // Only a session still untitled (named after its folder, or a new chat) takes its title from the first message.
    const retitle = this.deps.store.countUserMessages(sessionId) === 0 &&
      (session.title === folderName(session.cwd) || session.title === this.untitled(session.cwd, session.project))
    const message: Message = {
      id: randomUUID(),
      sessionId,
      seq: this.deps.store.nextSeq(sessionId),
      role: 'user',
      text,
      wireText: wire,
      threadId,
      ...(attachments.length > 0 ? { attachments } : {}),
      createdAt: this.now()
    }
    this.deps.store.insertMessage(message)
    this.told(sessionId, seed && wire.startsWith(seed.text) ? wire.slice(seed.text.length) : wire)
    this.deps.emit({ type: 'message', message })
    this.listDraft(sessionId)
    if (retitle) {
      session = this.deps.store.updateSession(sessionId, { title: titleFrom(text) })
      this.deps.emit({ type: 'session', session })
    }

    const turn: Turn = { threadId, cancelled: false, afterToolCall: false, unsent: message.id, messageIds: [message.id], toolCallIds: new Set() }
    rt.turn = turn
    rt.editedPaths = new Set()
    this.deps.emit({ type: 'turnStart', sessionId, threadId })

    let result: TurnResult
    let recovery: Extract<GlossEvent, { type: 'turnEnd' }>['recovery']
    let autoScheduleAt: number | undefined
    let attachedTo: AgentConnection | undefined
    try {
      const conn = await this.connection(this.run(session))
      await this.attach(sessionId, conn)
      // Changes made elsewhere come in before the prompt goes out.
      await this.ensureFresh(sessionId, conn, () => true)
      const acpSessionId = await this.attach(sessionId, conn)
      if (turn.cancelled) {
        result = { stopReason: 'cancelled' }
      } else {
        attachedTo = conn
        const prompt = promptBlocks(wire, [...(seed?.images ?? []), ...attachments], conn.promptCapabilities)
        const slot = this.slot(this.run(session))
        slot.activePrompts++
        turn.unsent = undefined
        try {
          const res = await conn.prompt(acpSessionId, prompt)
          result = { stopReason: res.stopReason }
          if (seed) this.deps.store.rewindContextSent(sessionId)
        } finally {
          slot.activePrompts--
        }
      }
    } catch (err) {
      result = turn.cancelled ? { stopReason: 'cancelled' } : { error: errorMessage(err) }
      if (!turn.cancelled) {
        let cause = err
        while (cause instanceof Error && cause.cause) cause = cause.cause
        const signIn = isAuthRequired(cause)
        rt.failures ??= new Map()
        rt.failures.set(message.id, { signIn, fromThread })
        recovery = { messageId: message.id, action: signIn ? 'signIn' : 'retry' }
        if (!signIn && result.error) {
          const limit = await resolveUsageLimitFailure({
            agentId: session.agentId,
            cwd: session.cwd,
            errorText: result.error,
            cause,
            rateLimits: this.slot(this.run(session)).rateLimits,
            now: this.now(),
            // Limits are the account's: this session's agent process (see runId).
            fetchPlanUsage: this.deps.planUsage ? (_agent, cwd) => this.deps.planUsage!(this.run(session), cwd) : undefined
          })
          if (limit.isLimit) {
            let scheduled = false
            if (limit.resetsAt !== undefined && this.deps.autoContinueAtUsageLimit?.() === true) {
              const buffer = this.deps.resumeBufferMs ?? DEFAULT_RESUME_BUFFER_MS
              const sameReset = fromAutoContinue && rt.autoContinueChain?.lastResetsAt === limit.resetsAt
              const attempts = sameReset ? (rt.autoContinueChain!.attempts + 1) : 1
              if (attempts <= 2) {
                rt.autoContinueChain = { lastResetsAt: limit.resetsAt, attempts }
                const extraGrace = sameReset ? 60_000 * (attempts - 1) : 0
                autoScheduleAt = Math.max(limit.resetsAt + buffer + extraGrace, this.now() + (buffer > 0 ? 1_000 : 0))
                scheduled = true
              }
            }
            recovery.usageLimit = {
              ...(limit.resetsAt !== undefined ? { resetsAt: limit.resetsAt } : {}),
              ...(scheduled ? { scheduled: true } : {})
            }
          }
        }
      }
    }
    if (!result.error && result.stopReason !== 'end_turn' && result.stopReason !== 'cancelled') {
      rt.failures ??= new Map()
      rt.failures.set(message.id, { signIn: false, fromThread })
      recovery = { messageId: message.id, action: 'retry' }
    }
    if (!result.error && result.stopReason === 'end_turn') {
      rt.autoContinueChain = undefined
    }
    // The turn changed the agent's copy: remember its updatedAt so it isn't taken for a change made elsewhere.
    // Cancellation must reach the UI without waiting for session/list. A later
    // refresh can reconcile the timestamp if the user keeps this conversation.
    if (attachedTo && result.stopReason !== 'cancelled') await this.recordSynced(sessionId, attachedTo)
    rt.turn = undefined
    this.recordOutcome(turn, result)
    this.closeToolCalls(sessionId, turn, result)
    // A review's first pass (or a later review) lists findings: open their threads.
    if (threadId === null && session.review) await this.openFindings(sessionId, message.seq)
    if (autoScheduleAt !== undefined && !this.disposed && this.runtimes.get(sessionId) === rt && this.deps.store.getSession(sessionId)) {
      this.armScheduledContinue(sessionId, threadId, autoScheduleAt, true)
    }
    // The queue moves on after a turn that ended normally or was cancelled (a cancel
    // stops only that turn). A failed or cut-short turn pauses it, so the user can
    // look before more is sent.
    this.announceTurnEnd(sessionId, rt, threadId, result, recovery)
    return result
  }

  /** Moves the queue on, or pauses it, and tells the windows the turn ended. */
  private announceTurnEnd(
    sessionId: string,
    rt: SessionRuntime,
    threadId: string | null,
    result: TurnResult,
    recovery?: Extract<GlossEvent, { type: 'turnEnd' }>['recovery']
  ): void {
    let continues = false
    if (rt.queue.items.length > 0 && this.runtimes.get(sessionId) === rt) {
      continues = !result.error && (result.stopReason === 'end_turn' || result.stopReason === 'cancelled')
      if (rt.queue.paused !== !continues) this.setQueue(sessionId, { ...rt.queue, paused: !continues })
    }
    this.deps.emit({
      type: 'turnEnd', sessionId, threadId, ...result,
      ...(recovery ? { recovery } : {}),
      ...(continues ? { continues: true } : {}),
      ...(rt.jobs.size > 0 ? { jobsRunning: true } : {})
    })
    if (continues) this.drain(sessionId)
  }

  // Background jobs (SPEC → Background jobs)

  private jobThreads(rt: SessionRuntime): (string | null)[] {
    return [...new Set([...rt.jobs.values()].map((job) => job.threadId))]
  }

  private jobsChanged(sessionId: string, rt: SessionRuntime): void {
    clearTimeout(rt.jobsSettling)
    rt.jobsSettling = undefined
    if (rt.jobs.size > 0 || rt.turn) {
      this.deps.emit({ type: 'background', sessionId, threads: this.jobThreads(rt) })
      return
    }
    // Claude follows up right after a job ends, and its turn's end says the work is over.
    // Otherwise (Codex doesn't follow up) this does. The dot stays on until then, with no gap.
    rt.jobsSettling = setTimeout(() => {
      rt.jobsSettling = undefined
      if (this.disposed || this.runtimes.get(sessionId) !== rt) return
      this.deps.emit({ type: 'background', sessionId, threads: this.jobThreads(rt) })
      if (rt.turn || rt.jobs.size > 0) return
      const threadId = rt.lastJobThread ?? null
      rt.lastJobThread = undefined
      // The job's end changed the agent's copy: that isn't a change made elsewhere.
      if (rt.attachedTo) void this.recordSynced(sessionId, rt.attachedTo).catch(() => {})
      this.deps.emit({ type: 'turnEnd', sessionId, threadId, stopReason: 'end_turn' })
    }, JOBS_SETTLE_MS)
    rt.jobsSettling.unref?.()
  }

  /**
   * Forgets the session's jobs because they stopped with its process, without a word from the
   * agent. A job's tool call ends too: its own end won't come. No "finished" follows.
   */
  private endJobs(sessionId: string, rt: SessionRuntime, tell = true): void {
    clearInterval(rt.quietJobsWatch)
    rt.quietJobsWatch = undefined
    // With none running, a job that already ended may still be due its "finished".
    if (rt.jobs.size === 0) return
    clearTimeout(rt.jobsSettling)
    rt.jobsSettling = undefined
    rt.lastJobThread = undefined
    for (const id of rt.jobs.keys()) {
      const existing = this.deps.store.getToolCall(sessionId, id)
      if (!existing || (existing.status !== 'pending' && existing.status !== 'in_progress')) continue
      const toolCall = { ...existing, status: 'cancelled' }
      this.deps.store.upsertToolCall(toolCall)
      if (tell) this.deps.emit({ type: 'toolCall', toolCall })
    }
    rt.jobs.clear()
    if (tell) this.deps.emit({ type: 'background', sessionId, threads: [] })
  }

  /** A job's tool call reached its final status. */
  private jobToolCallChanged(sessionId: string, rt: SessionRuntime, toolCall: ToolCall): void {
    const job = rt.jobs.get(toolCall.id)
    if (!job || toolCall.status === 'pending' || toolCall.status === 'in_progress') return
    rt.jobs.delete(toolCall.id)
    rt.lastJobThread = job.threadId
    this.jobsChanged(sessionId, rt)
  }

  private configOf(sessionId: string): AgentConfig | undefined {
    const run = this.runOf(sessionId)
    return run ? this.slot(run).config : undefined
  }

  /** A tool result saying a job went to the background, from an agent that says nothing more about it. */
  private noticeQuietJob(sessionId: string, rt: SessionRuntime, turn: Turn, toolCall: ToolCall): void {
    if (toolCall.status !== 'completed' || rt.jobs.has(toolCall.id)) return
    const config = this.configOf(sessionId)
    const byResult = !!config?.quietJobResult && toolCallText(toolCall).some((text) => config.quietJobResult!.test(text))
    if (!byResult && !config?.quietJobTitle?.test(toolCall.title)) return
    rt.jobs.set(toolCall.id, { threadId: toolCall.threadId, quietFrom: turn })
    rt.lastJobThread = toolCall.threadId
    this.jobsChanged(sessionId, rt)
  }

  /** The agent was told in this turn that a job ended. Which one it doesn't say, so the oldest of the turn's. */
  private quietJobEnded(sessionId: string, rt: SessionRuntime, turn: Turn): void {
    for (const [id, job] of rt.jobs) {
      if (job.quietFrom !== turn) continue
      rt.jobs.delete(id)
      this.jobsChanged(sessionId, rt)
      return
    }
  }

  /**
   * A turn ended. Its agent reports nothing about quiet jobs, and whatever it was told about an
   * earlier turn's during this one looks like this turn's work, so those are no longer known to run.
   * This turn's are watched for.
   */
  private settleQuietJobs(sessionId: string, rt: SessionRuntime, turn: Turn): void {
    let forgot = false
    for (const [id, job] of rt.jobs) {
      if (!job.quietFrom || job.quietFrom === turn) continue
      rt.jobs.delete(id)
      forgot = true
    }
    if (forgot) this.deps.emit({ type: 'background', sessionId, threads: this.jobThreads(rt) })
    const quiet = [...rt.jobs.values()].some((job) => job.quietFrom)
    if (!quiet) {
      clearInterval(rt.quietJobsWatch)
      rt.quietJobsWatch = undefined
    } else if (!rt.quietJobsWatch) {
      this.watchQuietJobs(sessionId, rt)
    }
  }

  /**
   * The agent's history changes when it is told a job ended and answers. Once that has settled,
   * loading the session, without closing it, shows the answer.
   */
  private watchQuietJobs(sessionId: string, rt: SessionRuntime): void {
    let last: string | undefined
    let settled = 0
    let checking = false
    const stop = (): void => {
      clearInterval(rt.quietJobsWatch)
      rt.quietJobsWatch = undefined
    }
    const check = async (): Promise<void> => {
      const conn = rt.attachedTo
      const session = this.deps.store.getSession(sessionId)
      if (this.disposed || !session || this.runtimes.get(sessionId) !== rt) return stop()
      if (rt.turn || rt.attaching || !conn) return
      const updatedAt = await this.agentUpdatedAt(conn, session).catch(() => undefined)
      if (rt.turn || rt.attaching || !updatedAt || updatedAt === this.deps.store.getSession(sessionId)?.syncedAt) return
      if (updatedAt !== last) {
        last = updatedAt
        settled = 0
        return
      }
      if (++settled < 2) return
      stop()
      for (const [id, job] of rt.jobs) {
        if (!job.quietFrom) continue
        rt.jobs.delete(id)
        rt.lastJobThread = job.threadId
      }
      await this.reattach(sessionId, conn, false).catch((err: unknown) => {
        if (!this.disposed && this.deps.store.getSession(sessionId)) this.notice(sessionId, null, `Couldn't reload the session from the agent: ${errorMessage(err)}`)
      })
      this.jobsChanged(sessionId, rt)
    }
    rt.quietJobsWatch = setInterval(() => {
      if (checking) return
      checking = true
      void check().finally(() => { checking = false })
    }, this.deps.quietJobPollMs ?? QUIET_JOB_POLL_MS)
    rt.quietJobsWatch.unref?.()
  }

  /** What Claude Code reports about the session, besides its log. */
  private onClaudeMessage(notification: ClaudeMessageNotification): void {
    if (this.disposed) return
    const sessionId = this.byAcpId.get(notification.sessionId)
    const rt = sessionId ? this.runtimes.get(sessionId) : undefined
    if (!sessionId || !rt) return
    const { message } = notification
    if (message.subtype === 'background_tasks_changed') {
      this.setClaudeJobs(sessionId, rt, liveTaskIds(message.tasks))
    } else if (message.subtype === 'session_state_changed') {
      // With a turn open, this is that turn's own state. A load's replay isn't work.
      if (message.state === 'running' && !rt.turn && rt.attachedTo && !rt.attaching && !rt.loading && !rt.rewinding && !rt.resetting) {
        this.startAutoTurn(sessionId, rt)
      } else if (message.state === 'idle' && rt.turn?.auto) {
        void this.endAutoTurn(sessionId, rt, { stopReason: 'end_turn' })
      }
    }
  }

  /** Claude Code's whole list of live tasks, sent each time it changes. */
  private setClaudeJobs(sessionId: string, rt: SessionRuntime, taskIds: string[]): void {
    const live = new Set(taskIds)
    let changed = false
    for (const [id, job] of rt.jobs) {
      if (live.has(id)) continue
      rt.jobs.delete(id)
      rt.lastJobThread = job.threadId
      changed = true
    }
    for (const id of live) {
      if (rt.jobs.has(id)) continue
      // A job started by a job's follow-up, or by a subagent, belongs where the last one did.
      const threadId = rt.turn ? rt.turn.threadId : rt.lastJobThread ?? null
      rt.jobs.set(id, { threadId })
      rt.lastJobThread = threadId
      changed = true
    }
    if (changed) this.jobsChanged(sessionId, rt)
  }

  /** The agent went back to work on its own, usually to report on a job that ended. */
  private startAutoTurn(sessionId: string, rt: SessionRuntime): void {
    const settling = rt.jobsSettling !== undefined
    clearTimeout(rt.jobsSettling)
    rt.jobsSettling = undefined
    const threadId = this.followUpThread(sessionId, rt)
    rt.turn = { threadId, cancelled: false, afterToolCall: false, messageIds: [], toolCallIds: new Set(), auto: true }
    rt.editedPaths = new Set()
    this.deps.emit({ type: 'turnStart', sessionId, threadId })
    if (settling) this.deps.emit({ type: 'background', sessionId, threads: this.jobThreads(rt) })
  }

  /** The thread of the job the agent follows up on; the main conversation if that's gone or unknown. */
  private followUpThread(sessionId: string, rt: SessionRuntime): string | null {
    const home = this.forkHome(sessionId)
    if (home) return home.threadId
    const threadId = rt.lastJobThread ?? null
    return threadId !== null && this.deps.store.listThreads(sessionId).some((t) => t.id === threadId) ? threadId : null
  }

  private async endAutoTurn(sessionId: string, rt: SessionRuntime, result: TurnResult): Promise<void> {
    const turn = rt.turn
    if (!turn?.auto) return
    // Its message goes in the agent's history: remember that, so it isn't taken for a change made elsewhere.
    if (rt.attachedTo && result.stopReason === 'end_turn') await this.recordSynced(sessionId, rt.attachedTo).catch(() => {})
    if (rt.turn !== turn) return
    rt.turn = undefined
    rt.lastJobThread = rt.jobs.size > 0 ? rt.lastJobThread : undefined
    this.closeToolCalls(sessionId, turn, result)
    this.announceTurnEnd(sessionId, rt, turn.threadId, result)
  }

  /** Retry only a failed attempt recorded by this app run, preserving its thread and attachments. */
  async retry(sessionId: string, messageId: string): Promise<TurnResult> {
    const session = this.session(sessionId)
    const rt = this.runtime(sessionId)
    const failure = rt.failures?.get(messageId)
    const message = this.deps.store.getMessage(messageId)
    if (!failure || !message || message.sessionId !== sessionId) throw new Error('This failed turn is no longer available.')
    if (failure.pending || rt.turn) throw new Error('Wait for the current attempt to finish before retrying.')
    failure.pending = true
    try {
      if (failure.signIn) {
        const conn = await this.connection(this.run(session))
        if (conn.authMethods.length === 0) throw new Error('The agent offers no sign-in methods. Sign in outside Gloss, then try again.')
        if (!await this.requestSignIn(session.agentId, conn)) throw new SignInCancelledError()
      }
      // Sign-in may have taken time. Recheck before sending into this session.
      if (this.runtimes.get(sessionId) !== rt || rt.failures?.get(messageId) !== failure) throw new Error('This failed turn is no longer available.')
      if (rt.turn) throw new Error('Wait for the running turn to finish before retrying.')
      this.clearScheduledContinue(sessionId)
      rt.autoContinueChain = undefined
      rt.failures!.delete(messageId)
      return await this.runTurn(sessionId, message.text, message.threadId, message.attachments ?? [], failure.fromThread, message.wireText)
    } finally {
      failure.pending = false
    }
  }

  /** Marks the turn's user messages with how it ended (SPEC → Turn outcomes). */
  private recordOutcome(turn: Turn, result: TurnResult): void {
    const outcome: TurnOutcome =
      result.error
        ? 'failed'
        : result.stopReason === 'end_turn'
          ? 'completed'
          : result.stopReason === 'cancelled'
            ? 'cancelled'
            : 'failed'
    for (const id of turn.messageIds) {
      const message = this.deps.store.getMessage(id)
      if (!message) continue
      this.deps.store.setMessageOutcome(id, outcome)
      this.deps.emit({ type: 'message', message: { ...message, outcome } })
    }
  }

  /** A tool call still running when its turn ends (the agent doesn't always report a cancelled one) stops showing as running. */
  private closeToolCalls(sessionId: string, turn: Turn, result: TurnResult): void {
    const status = result.stopReason === 'cancelled' ? 'cancelled' : 'failed'
    const rt = this.runtime(sessionId)
    const outlives = result.stopReason === 'end_turn' && !result.error
    let started = false
    for (const id of turn.toolCallIds) {
      const existing = this.deps.store.getToolCall(sessionId, id)
      if (!existing || (existing.status !== 'pending' && existing.status !== 'in_progress')) continue
      if (rt.jobs.has(id)) continue
      const config = this.configOf(sessionId)
      if (outlives && existing.status === 'in_progress' && (config?.toolCallsOutliveTurns || config?.quietToolCallsOutliveTurns)) {
        // Its end comes as a tool call update, or, for a quiet one, from the session's history.
        rt.jobs.set(id, { threadId: existing.threadId, ...(config.quietToolCallsOutliveTurns ? { quietFrom: turn } : {}) })
        rt.lastJobThread = existing.threadId
        started = true
        continue
      }
      const toolCall = { ...existing, status }
      this.deps.store.upsertToolCall(toolCall)
      this.deps.emit({ type: 'toolCall', toolCall })
    }
    if (started) this.jobsChanged(sessionId, rt)
    this.settleQuietJobs(sessionId, rt, turn)
  }

  private setQueue(sessionId: string, queue: MessageQueue): void {
    this.runtime(sessionId).queue = queue
    this.deps.emit({ type: 'queue', sessionId, queue })
  }

  /** Starts the next queued message if the session is idle and its queue isn't paused. */
  private drain(sessionId: string): void {
    const rt = this.runtimes.get(sessionId)
    if (!rt || rt.rewinding || rt.resetting || rt.turn || rt.settingUp || rt.renamingBranch || rt.queue.paused) return
    const [next, ...rest] = rt.queue.items
    if (!next) return
    this.setQueue(sessionId, { items: rest, paused: false })
    this.runTurn(sessionId, next.text, next.threadId, next.attachments, next.fromThread ?? null, undefined, next.forkSummary).catch((err: unknown) =>
      this.notice(sessionId, next.threadId, `Couldn't send a queued message: ${errorMessage(err)}`)
    )
  }

  /** Replaces a queued message's text. */
  editQueued(sessionId: string, id: string, text: string): void {
    this.session(sessionId)
    const rt = this.runtime(sessionId)
    const item = rt.queue.items.find((q) => q.id === id)
    if (!item) throw new Error('That message has already been sent.')
    const trimmed = text.trim()
    if (!trimmed && item.attachments.length === 0) throw new Error("A queued message can't be empty. Remove it instead.")
    this.setQueue(sessionId, {
      ...rt.queue,
      items: rt.queue.items.map((q) => (q.id === id ? { ...q, text: trimmed } : q))
    })
  }

  removeQueued(sessionId: string, id: string): void {
    this.session(sessionId)
    const rt = this.runtime(sessionId)
    if (!rt.queue.items.some((q) => q.id === id)) throw new Error('That message has already been sent.')
    const items = rt.queue.items.filter((q) => q.id !== id)
    this.setQueue(sessionId, { items, paused: rt.queue.paused && items.length > 0 })
  }

  /** Sends the next queued message after the queue paused (once the running turn, if any, ends). */
  resumeQueue(sessionId: string): void {
    this.session(sessionId)
    const rt = this.runtime(sessionId)
    if (!rt.queue.paused) return
    this.setQueue(sessionId, { ...rt.queue, paused: false })
    this.drain(sessionId)
  }

  /** Schedules "Continue where you left off." in `threadId` at `resumeAt` (ms since epoch). */
  scheduleContinue(sessionId: string, threadId: string | null, resumeAt: number): void {
    const session = this.session(sessionId)
    if (!AUTO_CONTINUE_AGENTS.has(session.agentId)) throw new Error('Scheduled continuation is only supported for Claude Code, Codex and Antigravity.')
    if (!Number.isFinite(resumeAt)) throw new Error('Invalid resume time.')
    this.anchorOf(sessionId, threadId)
    const fork = this.forkOfThread(sessionId, threadId)
    const targetId = fork ?? sessionId
    const rt = this.runtime(targetId)
    if (rt.rewinding || rt.resetting) throw new Error('Wait for conversation reset or rewind to finish.')
    if (rt.turn) throw new Error('A turn is already running in this session.')
    rt.autoContinueChain = undefined
    this.armScheduledContinue(targetId, threadId, Math.max(resumeAt, this.now()), false)
  }

  /** Cancels any pending usage-limit continuation on `sessionId`. */
  cancelScheduledContinue(sessionId: string): void {
    this.clearScheduledContinue(sessionId)
  }

  private scheduledContinueView(rt: SessionRuntime): ScheduledContinue | null {
    return rt.scheduledContinue
      ? { threadId: rt.scheduledContinue.threadId, resumeAt: rt.scheduledContinue.resumeAt, automatic: rt.scheduledContinue.automatic }
      : null
  }

  private armScheduledContinue(sessionId: string, threadId: string | null, resumeAt: number, automatic: boolean): void {
    const rt = this.runtime(sessionId)
    if (rt.scheduledContinue) clearTimeout(rt.scheduledContinue.timer)
    const entry: NonNullable<SessionRuntime['scheduledContinue']> = {
      threadId,
      resumeAt,
      automatic,
      timer: undefined as unknown as ReturnType<typeof setTimeout>
    }
    rt.scheduledContinue = entry
    this.deps.emit({ type: 'scheduledContinue', sessionId, scheduled: this.scheduledContinueView(rt) })
    this.tickScheduledContinue(sessionId, rt, entry)
  }

  /**
   * Re-checks the wall clock at most once a minute so multi-day weekly resets never overflow
   * Node's 32-bit timer limit and brief system sleep doesn't drift the wake time.
   */
  private tickScheduledContinue(
    sessionId: string,
    rt: SessionRuntime,
    entry: NonNullable<SessionRuntime['scheduledContinue']>
  ): void {
    if (this.disposed || this.runtimes.get(sessionId) !== rt || rt.scheduledContinue !== entry) return
    const remaining = entry.resumeAt - this.now()
    if (remaining <= 0) {
      void this.fireScheduledContinue(sessionId, rt, entry)
      return
    }
    entry.timer = setTimeout(() => {
      this.tickScheduledContinue(sessionId, rt, entry)
    }, Math.min(remaining, 60_000))
  }

  private async fireScheduledContinue(
    sessionId: string,
    rt: SessionRuntime,
    entry: NonNullable<SessionRuntime['scheduledContinue']>
  ): Promise<void> {
    if (this.disposed || this.runtimes.get(sessionId) !== rt || rt.scheduledContinue !== entry) return
    clearTimeout(entry.timer)
    rt.scheduledContinue = undefined
    this.deps.emit({ type: 'scheduledContinue', sessionId, scheduled: null })
    if (!this.deps.store.getSession(sessionId) || rt.turn || rt.rewinding || rt.resetting) return
    let threadId = entry.threadId
    if (threadId !== null) {
      const thread = this.deps.store.getThread(threadId)
      if (!thread || (thread.sessionId !== sessionId && this.forkHome(sessionId)?.threadId !== threadId)) threadId = null
    }
    try {
      await this.runTurn(sessionId, CONTINUE_AT_USAGE_LIMIT_PROMPT, threadId, [], null, undefined, undefined, entry.automatic)
    } catch (err) {
      if (!this.disposed && this.deps.store.getSession(sessionId)) {
        this.notice(sessionId, threadId, `Couldn't continue after usage limit: ${errorMessage(err)}`)
      }
    }
  }

  private clearScheduledContinue(sessionId: string, emit = true): void {
    const rt = this.runtimes.get(sessionId)
    if (!rt?.scheduledContinue) return
    clearTimeout(rt.scheduledContinue.timer)
    rt.scheduledContinue = undefined
    if (emit && this.deps.store.getSession(sessionId)) {
      this.deps.emit({ type: 'scheduledContinue', sessionId, scheduled: null })
    }
  }

  async cancel(sessionId: string): Promise<void> {
    const rt = this.runtimes.get(sessionId)
    if (!rt?.turn) {
      this.clearScheduledContinue(sessionId)
      return
    }
    rt.turn.cancelled = true
    const session = this.session(sessionId)
    // A turn waiting on sign-in stops waiting.
    this.settleSignIn(session.agentId, false)
    if (rt.attachedTo && !rt.loading) await rt.attachedTo.cancel(session.acpSessionId)
    // And so does one waiting on the user: after session/cancel, ACP has the client answer `cancelled`.
    this.withdrawRequests(sessionId)
    // No prompt will answer for a turn the agent started on its own.
    if (rt.turn?.auto) await this.endAutoTurn(sessionId, rt, { stopReason: 'cancelled' })
  }

  // Agent → client

  private onUpdate(agentId: string, n: acp.SessionNotification): void {
    if (this.disposed) return
    const u = n.update
    // codex-acp emits connection diagnostics as synthetic tools on every resume.
    // Keep these out of both live turns and history replay; /mcp exposes status.
    if (parseRun(agentId).agent === 'codex' && (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') && u.toolCallId.startsWith('mcp_startup.')) return
    if (this.onSubagentUpdate(n)) return
    const sessionId = this.byAcpId.get(n.sessionId)

    const limit = u.sessionUpdate === 'usage_update' ? claudeRateLimit(u._meta) : null
    if (limit) {
      const current = this.slot(agentId).rateLimits
      this.setRateLimits(agentId, [...current.filter((l) => l.window !== limit.window), limit])
    }

    // What the agent reports about the session, at any time.
    const pending = this.pendingLive.get(n.sessionId)
    const live = liveUpdate(u)
    if (live) {
      if (sessionId) this.setLive(sessionId, live)
      else this.pendingLive.set(n.sessionId, { ...pending, ...live })
      return
    }
    if (!sessionId) return
    const rt = this.runtimes.get(sessionId)
    if (!rt) return

    switch (u.sessionUpdate) {
      case 'current_mode_update':
        // The agent switched modes itself (e.g. Claude Code leaving Plan once the plan is approved).
        this.modeChanged(sessionId, u.currentModeId)
        return
    }

    // session/load replays the history: it is synced once the load ends (SPEC → Shared sessions).
    if (rt.loading) {
      if (isLogUpdate(u)) rt.replay?.push(u)
      return
    }
    // Conversation updates are recorded during a turn.
    const turn = rt.turn
    if (!turn) {
      // A background job's tool call goes on after its turn.
      if (u.sessionUpdate === 'tool_call_update' && rt.jobs.has(u.toolCallId)) this.updateJobToolCall(sessionId, rt, u)
      return
    }
    const { store, emit } = this.deps

    switch (u.sessionUpdate) {
      case 'agent_message_chunk': {
        if (u.content.type !== 'text') return
        const messageId = u.messageId ?? undefined
        let m = turn.agentMessage
        const differentMessage =
          messageId !== undefined && m?.acpMessageId !== undefined && m.acpMessageId !== messageId
        // Replying again with no tool between: the agent was told a job ended.
        if (differentMessage && !turn.afterToolCall) this.quietJobEnded(sessionId, rt, turn)
        if (!m || turn.afterToolCall || differentMessage) {
          m = {
            id: randomUUID(),
            sessionId,
            seq: store.nextSeq(sessionId),
            role: 'agent',
            text: '',
            threadId: turn.threadId,
            ...(messageId !== undefined ? { acpMessageId: messageId } : {}),
            createdAt: this.now()
          }
          m.text = u.content.text
          store.insertMessage(m)
          turn.agentMessage = m
          turn.afterToolCall = false
          emit({ type: 'message', message: { ...m } })
          return
        }
        // Only what was added goes to the windows; the store coalesces the writes.
        const offset = m.text.length
        m.text += u.content.text
        store.updateMessageText(m.id, m.text)
        emit({ type: 'messageText', sessionId: m.sessionId, messageId: m.id, threadId: m.threadId, offset, text: u.content.text })
        return
      }
      case 'tool_call': {
        this.recordEditedPaths(sessionId, u)
        const existing = store.getToolCall(sessionId, u.toolCallId)
        const toolCall = {
          id: u.toolCallId,
          sessionId,
          messageSeq: existing?.messageSeq ?? store.nextSeq(sessionId),
          threadId: existing?.threadId ?? turn.threadId,
          title: u.title,
          status: u.status ?? 'pending',
          ...(u.kind ? { kind: u.kind } : {}),
          ...(u.content ? { content: u.content } : {})
        }
        store.upsertToolCall(toolCall)
        turn.afterToolCall = true
        turn.toolCallIds.add(toolCall.id)
        emit({ type: 'toolCall', toolCall })
        return
      }
      case 'tool_call_update': {
        this.recordEditedPaths(sessionId, u)
        const existing = store.getToolCall(sessionId, u.toolCallId)
        const toolCall = existing
          ? { ...existing }
          : {
              id: u.toolCallId,
              sessionId,
              messageSeq: store.nextSeq(sessionId),
              threadId: turn.threadId,
              title: 'Tool call',
              status: 'pending'
            }
        if (u.title != null) toolCall.title = u.title
        if (u.status != null) toolCall.status = u.status
        if (u.kind != null) toolCall.kind = u.kind
        if (u.content != null) toolCall.content = u.content
        store.upsertToolCall(toolCall)
        if (!existing) turn.afterToolCall = true
        turn.toolCallIds.add(toolCall.id)
        emit({ type: 'toolCall', toolCall })
        this.jobToolCallChanged(sessionId, rt, toolCall)
        this.noticeQuietJob(sessionId, rt, turn, toolCall)
        return
      }
      case 'plan': {
        // Each update lists the whole plan: the turn's first one starts its checklist, later ones replace it.
        const entries = u.entries.map(planEntry)
        if (!turn.plan && entries.length === 0) return
        const plan: Plan = turn.plan
          ? { ...turn.plan, entries }
          : { id: randomUUID(), sessionId, seq: store.nextSeq(sessionId), threadId: turn.threadId, entries }
        store.upsertPlan(plan)
        if (!turn.plan) turn.afterToolCall = true
        turn.plan = plan
        emit({ type: 'plan', plan })
        return
      }
      default:
        // thoughts, etc.: not shown.
        return
    }
  }

  // Sub-agents (SPEC → Sub-agents)

  /**
   * Takes an update about a sub-agent, or from its own session, into its card. Returns
   * false for the parent's other updates, which take the usual path.
   */
  private onSubagentUpdate(n: acp.SessionNotification): boolean {
    const u = n.update
    const owner = this.subagentSessions.get(n.sessionId)
    const sessionId = owner?.sessionId ?? this.byAcpId.get(n.sessionId)
    const rt = sessionId ? this.runtimes.get(sessionId) : undefined
    if (!sessionId || !rt) return false
    switch (u.sessionUpdate) {
      case 'subagent_update': {
        let child = this.subagentSessions.get(u.sessionId)
        if (!child) {
          child = { sessionId, nested: !!owner }
          this.subagentSessions.set(u.sessionId, child)
        }
        if (u.title !== undefined) child.title = u.title ?? undefined
        if (u.description !== undefined) child.role = u.description ?? undefined
        if (u.state) child.state = u.state
        const launchId = child.launchId
        if (!launchId) return true
        const entry = this.subagentEntry(rt, sessionId, launchId)
        if (!entry) return true
        if (child.nested) {
          // A sub-agent's own sub-agent is a step in its parent's feed.
          const step = entry.subagent.feed.find((i) => i.type === 'tool' && i.id === child.nestedLaunchId)
          if (step?.type === 'tool' && u.state) {
            const state = u.state as { state: string; stopReason?: string }
            step.status = subagentStatus({ state: state.state as Subagent['state'], stopReason: state.stopReason })
            this.subagentChanged(rt, sessionId, launchId, false)
          }
          return true
        }
        if (child.title) entry.title = child.title
        if (child.role) entry.subagent.role = child.role
        if (u.state) applyState(entry.subagent, u.state, rt.loading ? undefined : this.now())
        this.subagentChanged(rt, sessionId, launchId, true)
        return true
      }
      case 'session_message': {
        const sender = u.senderSessionId ?? undefined
        const recipient = u.recipientSessionId ?? undefined
        if (owner) {
          // In a sub-agent's session: its copy of its prompt, or its launch of a sub-agent of its own.
          const nested = recipient && sender === n.sessionId && recipient !== n.sessionId ? this.subagentSessions.get(recipient) : undefined
          const launchId = owner.launchId
          if (nested && launchId) {
            nested.launchId = launchId
            nested.nestedLaunchId = u.messageId
            const entry = this.subagentEntry(rt, sessionId, launchId)
            if (entry && !entry.subagent.feed.some((i) => i.id === u.messageId)) {
              entry.subagent.feed.push({ type: 'tool', id: u.messageId, title: `Sub-agent: ${nested.title ?? 'task'}`, kind: SUBAGENT_KIND, status: 'in_progress' })
              this.subagentChanged(rt, sessionId, launchId, false)
            }
          }
          return true
        }
        if (recipient && sender === n.sessionId && recipient !== n.sessionId) {
          this.subagentLaunched(rt, sessionId, recipient, u.messageId, messageText(u.content))
        } else if (sender && recipient === n.sessionId) {
          const child = this.subagentSessions.get(sender)
          const launchId = child && !child.nested ? child.launchId : undefined
          const entry = launchId ? this.subagentEntry(rt, sessionId, launchId) : undefined
          const reply = cleanReply(messageText(u.content))
          if (entry && launchId && reply) {
            entry.subagent.reply = reply
            this.subagentChanged(rt, sessionId, launchId, true)
          }
        }
        return true
      }
    }
    if (!owner) return false
    // The sub-agent's own session: what it says and does goes to its feed.
    if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') this.recordEditedPaths(sessionId, u)
    const launchId = owner.launchId
    const entry = launchId ? this.subagentEntry(rt, sessionId, launchId) : undefined
    if (entry && launchId && applyFeedUpdate(entry.subagent, u)) this.subagentChanged(rt, sessionId, launchId, false)
    return true
  }

  /** The parent sent a sub-agent its task: its card goes in the log, where the launch was. */
  private subagentLaunched(rt: SessionRuntime, sessionId: string, acpSessionId: string, launchId: string, prompt: string): void {
    let child = this.subagentSessions.get(acpSessionId)
    if (!child) {
      child = { sessionId, nested: false }
      this.subagentSessions.set(acpSessionId, child)
    }
    child.launchId = launchId
    const subagent: Subagent = { acpSessionId, ...(child.role ? { role: child.role } : {}), ...(prompt ? { prompt } : {}), state: 'running', feed: [] }
    if (!rt.loading) subagent.startedAt = this.now()
    if (child.state) applyState(subagent, child.state, rt.loading ? undefined : this.now())
    const title = child.title ?? child.role ?? 'Sub-agent'
    if (rt.loading) {
      // Synced with the rest of the replay, then given its feed (`syncSubagents`).
      rt.replay?.push({
        sessionUpdate: 'tool_call',
        toolCallId: launchId,
        title,
        kind: SUBAGENT_KIND as acp.ToolKind,
        status: subagentStatus(subagent) as acp.ToolCallStatus
      })
      rt.replaySubagents?.set(launchId, { title, subagent })
      return
    }
    const existing = this.deps.store.getToolCall(sessionId, launchId)
    const known = existing ? subagentOf(existing) : null
    if (known) {
      // Launched again (resumed): its card keeps its place and what it did before.
      subagent.feed = known.feed
      if (known.startedAt !== undefined) subagent.startedAt = known.startedAt
    }
    this.subagents.set(subagentKey(sessionId, launchId), { title, subagent })
    const toolCall: ToolCall = {
      id: launchId,
      sessionId,
      messageSeq: existing?.messageSeq ?? this.deps.store.nextSeq(sessionId),
      threadId: existing ? existing.threadId : (rt.turn?.threadId ?? rt.lastJobThread ?? null),
      title,
      kind: SUBAGENT_KIND,
      status: subagentStatus(subagent),
      content: { subagent }
    }
    this.deps.store.upsertToolCall(toolCall)
    this.deps.emit({ type: 'toolCall', toolCall })
    // The parent's next words start a message of their own, after the card.
    if (rt.turn) rt.turn.afterToolCall = true
  }

  /** The sub-agent of the card `launchId`, kept in memory while it's updated. */
  private subagentEntry(rt: SessionRuntime, sessionId: string, launchId: string): SubagentEntry | undefined {
    if (rt.loading) return rt.replaySubagents?.get(launchId)
    const key = subagentKey(sessionId, launchId)
    let entry = this.subagents.get(key)
    if (!entry) {
      const toolCall = this.deps.store.getToolCall(sessionId, launchId)
      const subagent = toolCall ? subagentOf(toolCall) : null
      if (!toolCall || !subagent) return undefined
      entry = { title: toolCall.title, subagent }
      this.subagents.set(key, entry)
    }
    return entry
  }

  /** Writes the card: now for a change of state, else with the next batch. */
  private subagentChanged(rt: SessionRuntime, sessionId: string, launchId: string, now: boolean): void {
    if (rt.loading) return
    this.dirtySubagents.add(subagentKey(sessionId, launchId))
    if (now) this.flushSubagents()
    else this.subagentFlush ??= setTimeout(() => this.flushSubagents(), SUBAGENT_FLUSH_MS)
  }

  private flushSubagents(): void {
    if (this.subagentFlush) clearTimeout(this.subagentFlush)
    this.subagentFlush = undefined
    if (this.disposed) return
    for (const key of this.dirtySubagents) {
      const [sessionId, launchId] = key.split(SUBAGENT_KEY_SEP)
      const entry = this.subagents.get(key)
      this.writeSubagent(sessionId, launchId, entry)
    }
    this.dirtySubagents.clear()
  }

  /** Writes a sub-agent to its card, which keeps its place and thread. */
  private writeSubagent(sessionId: string, launchId: string, entry: SubagentEntry | undefined): void {
    const existing = this.deps.store.getToolCall(sessionId, launchId)
    if (!entry || !existing) return
    const toolCall: ToolCall = {
      ...existing,
      title: entry.title,
      kind: SUBAGENT_KIND,
      status: subagentStatus(entry.subagent),
      content: { subagent: entry.subagent }
    }
    this.deps.store.upsertToolCall(toolCall)
    this.deps.emit({ type: 'toolCall', toolCall })
  }

  /** After a load's sync: the replayed sub-agents' cards get what the replay told of them. */
  private syncSubagents(sessionId: string, replayed: Map<string, SubagentEntry>): void {
    for (const [launchId, entry] of replayed) {
      const existing = this.deps.store.getToolCall(sessionId, launchId)
      const cached = existing ? subagentOf(existing) : null
      // The replay doesn't say when it ran; Gloss remembers what it saw.
      if (cached?.startedAt !== undefined) entry.subagent.startedAt = cached.startedAt
      if (cached?.endedAt !== undefined && entry.subagent.state !== 'running') entry.subagent.endedAt = cached.endedAt
      this.subagents.set(subagentKey(sessionId, launchId), entry)
      this.writeSubagent(sessionId, launchId, entry)
    }
  }

  /** The thread a sub-agent's card is in, where its questions go. */
  private subagentThread(sessionId: string, sub: SubagentSession | undefined): string | null | undefined {
    return sub?.launchId ? this.deps.store.getToolCall(sessionId, sub.launchId)?.threadId : undefined
  }

  /** Stops one sub-agent: session/cancel on its own session (SPEC → Sub-agents). */
  async stopSubagent(sessionId: string, launchId: string): Promise<void> {
    const rt = this.runtimes.get(sessionId)
    const toolCall = this.deps.store.getToolCall(sessionId, launchId)
    const subagent = toolCall ? subagentOf(toolCall) : null
    if (!rt?.attachedTo || !subagent) return
    await rt.attachedTo.cancel(subagent.acpSessionId)
  }

  /** Records an update to a background job's tool call, with no turn running. */
  private updateJobToolCall(sessionId: string, rt: SessionRuntime, u: acp.ToolCallUpdate): void {
    const existing = this.deps.store.getToolCall(sessionId, u.toolCallId)
    // Codex streams the command's output in `_meta`, which Gloss doesn't show.
    if (!existing || (u.title == null && u.status == null && u.kind == null && u.content == null)) return
    const toolCall = { ...existing }
    if (u.title != null) toolCall.title = u.title
    if (u.status != null) toolCall.status = u.status
    if (u.kind != null) toolCall.kind = u.kind
    if (u.content != null) toolCall.content = u.content
    this.deps.store.upsertToolCall(toolCall)
    this.deps.emit({ type: 'toolCall', toolCall })
    this.jobToolCallChanged(sessionId, rt, toolCall)
  }

  // Questions and approvals (SPEC → Questions and approvals)

  /**
   * Shows the agent's permission request in the thread of the running turn and waits for
   * the user's pick, or approves it right away when Gloss auto-approves for the session.
   */
  private async onPermission(req: acp.RequestPermissionRequest, signal: AbortSignal): Promise<acp.RequestPermissionResponse> {
    const sub = this.subagentSessions.get(req.sessionId)
    const sessionId = sub?.sessionId ?? this.byAcpId.get(req.sessionId)
    const rt = sessionId ? this.runtimes.get(sessionId) : undefined
    if (!sessionId || !rt) {
      console.warn(`[gloss] permission request for an unknown session ${req.sessionId}`)
      return { outcome: { outcome: 'cancelled' } }
    }
    if (rt.live.autoApprove) return autoApproval(req)
    const known = this.deps.store.getToolCall(sessionId, req.toolCall.toolCallId)
    const raw = req.toolCall.rawInput as { command?: unknown } | null | undefined
    const command = typeof raw?.command === 'string' ? raw.command : Array.isArray(raw?.command) ? raw.command.join(' ') : undefined
    const kind = req.toolCall.kind ?? known?.kind
    const content = req.toolCall.content ?? known?.content
    const answer = await this.ask(sessionId, signal, {
      kind: 'permission',
      title: req.toolCall.title ?? known?.title ?? 'Tool call',
      toolCallId: req.toolCall.toolCallId,
      ...(kind ? { toolKind: kind } : {}),
      ...(content != null ? { content } : {}),
      ...(command ? { command } : {}),
      options: req.options.map((o): PermissionChoice => ({ id: o.optionId, name: o.name, kind: o.kind }))
    }, known?.threadId ?? this.subagentThread(sessionId, sub))
    return answer?.kind === 'permission' && 'optionId' in answer
      ? { outcome: { outcome: 'selected', optionId: answer.optionId } }
      : { outcome: { outcome: 'cancelled' } }
  }

  /** Shows the agent's question (a form elicitation) and waits for the user's answer. URL elicitations aren't supported. */
  private async onElicitation(req: acp.CreateElicitationRequest, signal: AbortSignal): Promise<acp.CreateElicitationResponse> {
    const acpSessionId = 'sessionId' in req && typeof req.sessionId === 'string' ? req.sessionId : undefined
    const sub = acpSessionId ? this.subagentSessions.get(acpSessionId) : undefined
    const sessionId = sub?.sessionId ?? (acpSessionId ? this.byAcpId.get(acpSessionId) : undefined)
    if (req.mode !== 'form' || !sessionId || !this.runtimes.has(sessionId) || !('requestedSchema' in req)) {
      console.warn(`[gloss] declined an elicitation Gloss can't show (mode ${String(req.mode)})`)
      return { action: 'decline' }
    }
    const toolCallId = 'toolCallId' in req && typeof req.toolCallId === 'string' ? req.toolCallId : undefined
    const known = toolCallId ? this.deps.store.getToolCall(sessionId, toolCallId) : undefined
    const answer = await this.ask(sessionId, signal, {
      kind: 'question',
      message: req.message,
      fields: questionFields(req.requestedSchema)
    }, known?.threadId ?? this.subagentThread(sessionId, sub))
    if (answer?.kind !== 'question') return { action: 'cancel' }
    return answer.action === 'accept' ? { action: 'accept', content: answer.content } : { action: answer.action }
  }

  /**
   * An MCP server of the session asks the user through Gloss, not through the agent
   * (SPEC → Questions and approvals → MCP servers asking through Gloss). A confirmation is
   * answered with its allow value when Gloss auto-approves for the session; anything else is
   * shown in the running turn's thread, as the agent's questions are.
   */
  async askFromServer(sessionId: string, req: McpAsk, signal: AbortSignal): Promise<McpAskAnswer> {
    const rt = this.runtimes.get(sessionId)
    if (!rt || !this.deps.store.getSession(sessionId)) return { action: 'decline' }
    const confirmation = req.confirmation && validConfirmation(req.requestedSchema, req.confirmation)
    if (confirmation && rt.live.autoApprove) {
      this.notice(sessionId, rt.turn?.threadId ?? null, `Auto-approved: ${req.message}`)
      return { action: 'accept', content: { [confirmation.field]: confirmation.allow } }
    }
    const answer = await this.ask(sessionId, signal, { kind: 'question', message: req.message, fields: questionFields(req.requestedSchema) }, undefined)
    if (answer?.kind !== 'question') return { action: 'cancel' }
    return answer.action === 'accept' ? { action: 'accept', content: answer.content } : { action: answer.action }
  }

  /**
   * Opens a request in the session and waits until the user answers it. Resolves to null
   * when it is withdrawn: the agent cancelled it, the turn was cancelled, or the agent stopped.
   */
  private ask(
    sessionId: string,
    signal: AbortSignal,
    body: DistributiveOmit<UserRequest, 'id' | 'sessionId' | 'threadId' | 'createdAt'>,
    threadId: string | null | undefined
  ): Promise<RequestAnswer | null> {
    const rt = this.runtime(sessionId)
    if (signal.aborted) return Promise.resolve(null)
    const request = {
      ...body,
      id: randomUUID(),
      sessionId,
      // The thread whose turn asked; the tool call's own thread if it is known.
      threadId: threadId !== undefined ? threadId : (rt.turn?.threadId ?? null),
      createdAt: this.now()
    } as UserRequest
    return new Promise((resolve) => {
      const settle = (answer: RequestAnswer | null): void => {
        if (rt.requests.get(request.id)?.settle !== settle) return
        rt.requests.delete(request.id)
        signal.removeEventListener('abort', onAbort)
        this.emitRequests(sessionId)
        resolve(answer)
      }
      const onAbort = (): void => settle(null)
      signal.addEventListener('abort', onAbort)
      rt.requests.set(request.id, { request, settle })
      this.emitRequests(sessionId)
    })
  }

  private emitRequests(sessionId: string): void {
    const rt = this.runtimes.get(sessionId)
    if (!rt || !this.deps.store.getSession(sessionId)) return
    this.deps.emit({ type: 'requests', sessionId, requests: [...rt.requests.values()].map((r) => r.request) })
  }

  /** Withdraws the session's open requests: the agent gets `cancelled`. */
  private withdrawRequests(sessionId: string): void {
    const rt = this.runtimes.get(sessionId)
    if (!rt) return
    for (const open of [...rt.requests.values()]) open.settle(null)
  }

  /** The user answered a question or approval. Rejects if it is no longer open or the answer doesn't fit it. */
  answerRequest(sessionId: string, requestId: string, answer: RequestAnswer): void {
    const open = this.runtimes.get(sessionId)?.requests.get(requestId)
    if (!open) throw new Error('The agent is no longer waiting for this.')
    const { request } = open
    if (answer.kind !== request.kind) throw new Error('That answer is for a different kind of request.')
    if (request.kind === 'permission' && 'optionId' in answer && !request.options.some((o) => o.id === answer.optionId)) {
      throw new Error('That is not one of the options.')
    }
    if (request.kind === 'question' && answer.kind === 'question' && answer.action === 'accept') {
      const error = answerError(request.fields, answer.content)
      if (error) throw new Error(error)
    }
    open.settle(answer)
  }
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never

/**
 * Gloss's own approval (SPEC → Permission modes): "allow once" over "allow always",
 * which can make the agent save a rule (e.g. into the project's settings). With no
 * allow option, the answer is `cancelled`.
 */
/**
 * The confirmation an MCP server asked with, if it fits the form: `field` is a string property
 * and, when the property lists its values, `allow` is one of them.
 */
export function validConfirmation(schema: unknown, c: { field: string; allow: string }): { field: string; allow: string } | null {
  if (typeof schema !== 'object' || schema === null) return null
  const { properties } = schema as { properties?: unknown }
  if (typeof properties !== 'object' || properties === null || !Object.hasOwn(properties, c.field)) return null
  const prop = (properties as Record<string, unknown>)[c.field] as { type?: unknown; enum?: unknown; oneOf?: unknown } | undefined
  if (typeof prop !== 'object' || prop === null || prop.type !== 'string') return null
  const values = Array.isArray(prop.enum) ? prop.enum
    : Array.isArray(prop.oneOf) ? prop.oneOf.map((o: unknown) => (o as { const?: unknown } | null)?.const)
    : null
  if (values && !values.includes(c.allow)) return null
  return { field: c.field, allow: c.allow }
}

function autoApproval(req: acp.RequestPermissionRequest): acp.RequestPermissionResponse {
  const allow = req.options.find((o) => o.kind === 'allow_once') ?? req.options.find((o) => o.kind === 'allow_always')
  if (!allow) {
    console.warn(`[gloss] permission request for "${req.toolCall.title ?? 'a tool'}" has no allow option`)
    return { outcome: { outcome: 'cancelled' } }
  }
  return { outcome: { outcome: 'selected', optionId: allow.optionId } }
}

function modeOptions(modes: acp.SessionModeState): SessionModes['options'] {
  return modes.availableModes.map((m) => ({ value: m.id, name: m.name, ...(m.description ? { description: m.description } : {}) }))
}

function isClear(text: string, attachments: Attachment[]): boolean {
  return text.trim() === '/clear' && attachments.length === 0
}

/**
 * Where a replayed user message of a fork's session goes: its first message names the
 * thread and says it is a fork; later ones follow it untagged. A summary for the main
 * conversation stays out of the thread, like what the fork inherited.
 */
function forkPlacement(
  wire: string,
  threads: Thread[],
  active: Map<string, number>,
  forkThread: string
): { threadId: string | null; text: string } {
  if (wire === FORK_SUMMARY_PROMPT) return { threadId: null, text: FORK_SUMMARY_LABEL }
  const placed = placeUserMessage(wire, threads, active)
  if (placed.threadId === forkThread) {
    return { threadId: forkThread, text: placed.text.startsWith(`${FORK_NOTE}\n`) ? placed.text.slice(FORK_NOTE.length + 1) : placed.text }
  }
  return placed.threadId === null && active.has(forkThread) ? { threadId: forkThread, text: wire } : placed
}

function sameAnchor(a: Anchor, b: Anchor): boolean {
  if (a.kind === 'listItem' && b.kind === 'listItem') {
    return a.path.length === b.path.length && a.path.every((v, i) => v === b.path[i])
  }
  if (a.kind === 'selection' && b.kind === 'selection') return a.start === b.start && a.end === b.end
  if (a.kind === 'line' && b.kind === 'line') {
    return a.file === b.file && a.side === b.side && a.start === b.start && a.end === b.end
  }
  if (a.kind === 'pin' && b.kind === 'pin') return a.image === b.image && a.pin === b.pin
  return false
}


/** Keeps only the anchor's known fields (it comes from the renderer). */
function normalizeAnchor(a: Anchor): Anchor {
  switch (a.kind) {
    case 'listItem':
      return { kind: 'listItem', path: [...a.path], text: a.text }
    case 'selection':
      return { kind: 'selection', start: a.start, end: a.end, text: a.text }
    case 'line':
      return { kind: 'line', file: a.file, side: a.side, start: a.start, end: a.end, text: a.text, lines: [...a.lines] }
    case 'pin':
      return { kind: 'pin', image: a.image, pin: a.pin, ...(a.screenshot ? { screenshot: a.screenshot } : {}), note: a.note, text: a.text }
  }
}

function toAuthMethodInfo(m: acp.AuthMethod): AuthMethodInfo {
  return {
    id: m.id,
    name: m.name,
    ...(m.description ? { description: m.description } : {}),
    kind: 'type' in m && m.type === 'terminal' ? 'terminal' : 'agent'
  }
}

/** A tool call's text content. */
function toolCallText(toolCall: ToolCall): string[] {
  if (!Array.isArray(toolCall.content)) return []
  return (toolCall.content as { type?: unknown; content?: { type?: unknown; text?: unknown } }[]).flatMap((block) =>
    block.type === 'content' && block.content?.type === 'text' && typeof block.content.text === 'string' ? [block.content.text] : []
  )
}

/** The ids in a `background_tasks_changed` list, without the housekeeping Claude Code starts itself. */
function liveTaskIds(tasks: unknown): string[] {
  if (!Array.isArray(tasks)) return []
  return tasks.flatMap((task: { task_id?: unknown; ambient?: unknown } | null) =>
    typeof task?.task_id === 'string' && task.ambient !== true ? [task.task_id] : []
  )
}

/**
 * A plan usage window from Claude Code's rate-limit info, which the Claude adapter
 * attaches to usage updates as `_meta["_claude/rateLimit"]` (the Agent SDK's
 * SDKRateLimitInfo). Null if there is none or it isn't recognizable.
 */
export function claudeRateLimit(meta: unknown): RateLimit | null {
  const info = (meta as Record<string, unknown> | null | undefined)?.['_claude/rateLimit'] as
    | Record<string, unknown>
    | undefined
  if (!info || typeof info.rateLimitType !== 'string') return null
  const status = info.status === 'rejected' ? 'rejected' : info.status === 'allowed_warning' ? 'warning' : 'allowed'
  const limit: RateLimit = { window: info.rateLimitType, status }
  if (typeof info.utilization === 'number' && Number.isFinite(info.utilization)) {
    // Undocumented scale: treat values up to 1 as a fraction.
    const pct = info.utilization <= 1 ? info.utilization * 100 : info.utilization
    limit.utilization = Math.max(0, Math.min(100, Math.round(pct)))
  }
  if (typeof info.resetsAt === 'number' && Number.isFinite(info.resetsAt)) {
    // Unix seconds.
    limit.resetsAt = info.resetsAt * 1000
  }
  return limit
}

/** The session state an update reports, if it is one of those. Plan limits are the agent's (`setRateLimits`). */
function liveUpdate(u: acp.SessionUpdate): Partial<SessionLive> | null {
  switch (u.sessionUpdate) {
    case 'available_commands_update':
      return {
        commands: [
          ...GLOSS_COMMANDS,
          ...u.availableCommands
            .filter((c) => !GLOSS_COMMANDS.some((g) => g.name === c.name))
            .map((c) => ({
              name: c.name,
              description: c.description,
              ...(c.input?.hint ? { hint: c.input.hint } : {})
            }))
        ]
      }
    case 'usage_update':
      return {
        usage: {
          used: u.used,
          size: u.size,
          ...(u.cost ? { cost: { amount: u.cost.amount, currency: u.cost.currency } } : {})
        }
      }
    case 'config_option_update':
      return configChoices(u.configOptions)
    default:
      return null
  }
}

/** The effort value Claude Code's adapter uses for "whatever Claude Code picks". */
export const DEFAULT_EFFORT = 'default'

/**
 * The effort to set: `wanted` when the model offers it, else, when the agent is on its
 * "default", the level its adapter recommends (medium, else the first). Null: leave it.
 */
export function concreteEffort(effort: ConfigChoice, wanted?: string): string | null {
  const levels = effort.options.map((o) => o.value).filter((v) => v !== DEFAULT_EFFORT)
  if (wanted && levels.includes(wanted)) return wanted
  if (effort.current !== DEFAULT_EFFORT) return null
  return levels.includes('medium') ? 'medium' : (levels[0] ?? null)
}

/** The agent's model and effort config options (categories "model" and "thought_level"). */
export function configChoices(options: acp.SessionConfigOption[]): Pick<SessionLive, 'model' | 'effort'> {
  return { model: selectOption(options, 'model'), effort: selectOption(options, 'thought_level') }
}

/** The agent's select config option of a category, flattened. */
function selectOption(options: acp.SessionConfigOption[], category: string): ConfigChoice | null {
  const o = options.find((x) => x.category === category && x.type === 'select')
  if (!o || o.type !== 'select') return null
  const flat = o.options.flatMap((x) => ('group' in x ? x.options : [x]))
  return {
    configId: o.id,
    current: o.currentValue,
    options: flat.map((x) => ({
      value: x.value,
      name: x.name,
      ...(x.description ? { description: x.description } : {})
    }))
  }
}

/** The prompt for a user message: its wire text, then the images and files the agent accepts. */
export function promptBlocks(
  wire: string,
  attachments: Attachment[],
  caps: acp.PromptCapabilities
): acp.ContentBlock[] {
  const blocks: acp.ContentBlock[] = wire.trim() ? [{ type: 'text', text: wire }] : []
  for (const a of attachments) {
    if (a.kind === 'image') {
      if (!caps.image) throw new Error("The agent doesn't accept images.")
      blocks.push({ type: 'image', data: a.data, mimeType: a.mimeType })
    } else {
      if (!caps.embeddedContext) throw new Error("The agent doesn't accept attached files.")
      blocks.push({
        type: 'resource',
        resource: {
          uri: a.path ? pathToFileURL(a.path).href : `file:///${encodeURIComponent(a.name)}`,
          text: a.text,
          ...(a.mimeType ? { mimeType: a.mimeType } : {})
        }
      })
    }
  }
  return blocks
}

function planEntry(e: acp.PlanEntry): PlanEntry {
  return { content: e.content, status: e.status, ...(e.priority ? { priority: e.priority } : {}) }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** The replay names a cached user message by an id it doesn't have yet. */
function newUserId(cached: Message, replayed: Extract<ReplayEntry, { type: 'user' }>): boolean {
  return replayed.acpMessageId !== undefined && replayed.acpMessageId !== cached.acpMessageId
}

function seqOf(c: CachedEntry): number {
  return c.type === 'message' ? c.message.seq : c.type === 'toolCall' ? c.toolCall.messageSeq : c.plan.seq
}

/** The replay's status for a tool call Gloss saw unfinished (its turn was cut short), or null. */
function toolStatus(cached: ToolCall, replayed: Pick<ToolCall, 'status'>): string | null {
  const unfinished = cached.status === 'pending' || cached.status === 'in_progress'
  return unfinished && replayed.status !== cached.status ? replayed.status : null
}

function folderName(cwd: string): string {
  return cwd.split(/[\\/]/).filter(Boolean).pop() ?? cwd
}

/** A review is of the open pull request while it compares the working tree with the PR's base (`prBase`). */
function reviewsPr(range: ReviewRange, prBase: string | null): boolean {
  return prBase !== null && range.baseRef === prBase && range.headRef === undefined
}

function projectAt(path: string): Project {
  return { path, name: folderName(path), where: folderWhere(path, homedir()) }
}

/** The folder's parent, with `home` shortened to ~: "~\Desktop", "/srv", "C:\". */
export function folderWhere(path: string, home: string): string {
  const trimmed = path.replace(/[\\/]+$/, '')
  const cut = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  if (cut < 0) return ''
  // A root keeps its separator: "/" and "C:\".
  const parent = trimmed.slice(0, cut === 0 || /^[a-zA-Z]:$/.test(trimmed.slice(0, cut)) ? cut + 1 : cut)
  if (!home) return parent
  if (samePath(parent, home)) return '~'
  const inHome = parent.length > home.length && /[\\/]/.test(parent[home.length]) && samePath(parent.slice(0, home.length), home)
  return inHome ? `~${parent.slice(home.length)}` : parent
}

function titleFrom(text: string): string {
  const line = text.trim().split('\n')[0]
  return line.length > TITLE_LENGTH ? `${line.slice(0, TITLE_LENGTH - 1)}…` : line
}
