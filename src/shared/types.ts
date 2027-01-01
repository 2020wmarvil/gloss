// The app's data model (see docs/SPEC.md → Data model).
import type { ReviewRange } from './review'

export type Session = {
  id: string
  agentId: string
  acpSessionId: string
  cwd: string
  /** Renamed in Gloss (`titleSet`), else the agent's title, else the first message or the folder name. */
  title: string
  /** The user renamed it in Gloss: the agent's title doesn't replace it. */
  titleSet?: true
  createdAt: number
  /** The newest message's time, else `createdAt`. Sorts the session list. */
  activeAt?: number
  /** The model picked for this session in Gloss (a model config option value), re-applied when it is resumed. */
  model?: string
  /** The effort picked for this session in Gloss (a thought_level config option value), re-applied likewise. */
  effort?: string
  /** The agent's permission mode for this session (an ACP mode id), re-applied when it is resumed (SPEC → Permission modes). */
  mode?: string
  /** Gloss approves the agent's permission requests itself. Only for agents without a bypass mode. */
  autoApprove?: boolean
  /** Sealed off from the machine: no tools, settings, instructions or MCP servers (SPEC → Incognito chats). */
  incognito?: true
  /** The agent's `updatedAt` for the session when Gloss last synced it (SPEC → Shared sessions). */
  syncedAt?: string
  /** A review session (SPEC → Review sessions): what its diff compares. */
  review?: ReviewRange
  /** Review sessions: threads on diff lines that aren't resolved. */
  openThreads?: number
  /** A review nothing was sent in yet: not listed, and dropped when it is replaced or Gloss restarts (SPEC → Review sessions). */
  draft?: true
  /** The project folder, for a session working in one of its worktrees (`cwd` is the worktree's folder). */
  project?: string
  /** A fork thread's own session (SPEC → Fork threads): never listed, shown as that thread of its parent. */
  forkOf?: { sessionId: string; threadId: string }
  /** The profile the session belongs to (SPEC → Profiles); absent for Default. */
  profile?: string
}

/** How New session starts one. `incognito`: sealed off from the machine (SPEC → Incognito chats). */
export type StartOptions = { incognito?: boolean }

/** One of a project's worktrees, or the project folder itself (SPEC → Worktrees). */
export type Worktree = {
  path: string
  /** Null on a detached HEAD. */
  branch: string | null
  /** The project folder. */
  main?: true
  /** What it holds that isn't anywhere else; undefined until read. */
  work?: { uncommitted: number; unpushed: number; pr: { number: number; state: string; url: string } | null; unfinished: boolean }
}

/**
 * A numbered pin on an annotated screenshot (SPEC → Visual feedback): where it is, in the
 * image's pixels, and the user's note. Pin n is the array's (n - 1)th.
 */
export type Pin = { x: number; y: number; note: string }

/** An image or file sent with a user message (SPEC → Attachments). */
export type Attachment =
  /** `data` is base64. `pins`: an annotated screenshot's pins, already drawn on the image. */
  | {
      kind: 'image'; name: string; mimeType: string; data: string; pins?: Pin[]
      /** Left out of a phone's session view (`data` is empty): the phone asks for it as it shows it (`bridge:image`). */
      deferred?: true
    }
  /** A text file, sent as embedded context. */
  | { kind: 'file'; name: string; path?: string; mimeType?: string; text: string }

export type Message = {
  id: string
  sessionId: string
  /** Position in the session's linear log, shared with tool calls. */
  seq: number
  role: 'user' | 'agent'
  /** What the user sees (no wire tag). For agent messages, accumulated markdown. */
  text: string
  /** User messages: exactly what was sent to the agent. */
  wireText?: string
  /** null = main thread. */
  threadId: string | null
  acpMessageId?: string
  /** User messages: images and files sent with it. */
  attachments?: Attachment[]
  /** User messages: injected into a running turn instead of starting one (SPEC → Steer). */
  steered?: true
  /** When it was recorded, ms since the epoch. Missing on messages stored before M9. */
  createdAt?: number
  /** User messages: how the turn they were sent in ended. Missing while it runs, and for turns Gloss didn't run. */
  outcome?: TurnOutcome
}

/** How a turn ended: `failed` covers errors and turns cut short (max tokens, refusal). */
export type TurnOutcome = 'completed' | 'cancelled' | 'failed'

/** A message sent while a turn was running, waiting for its turn (SPEC → Queue). Kept in memory only. */
export type QueuedMessage = {
  id: string
  /** The thread it was written in; it runs there. null = main thread. */
  threadId: string | null
  /** A main-thread message sent from this thread's composer (SPEC → Send to main). */
  fromThread?: string
  /** Sent from a fork thread: the fork's summary, which goes with it (SPEC → Fork threads). */
  forkSummary?: string
  text: string
  attachments: Attachment[]
}

/** A session's queued messages, sent in order as turns end. */
export type MessageQueue = {
  items: QueuedMessage[]
  /** A turn was cancelled, failed or stopped early: nothing more is sent until the user resumes or a turn ends normally. */
  paused: boolean
}

export type ToolCall = {
  /** ACP toolCallId. */
  id: string
  sessionId: string
  /** Ordering relative to messages. */
  messageSeq: number
  threadId: string | null
  title: string
  kind?: string
  /** pending | in_progress | completed | failed | cancelled */
  status: string
  content?: unknown
  /** Left out of a phone's session view (no `content`): the phone asks for it when it is expanded (`bridge:toolCall`). */
  deferred?: true
}

/**
 * A sub-agent the agent launched (SPEC → Sub-agents). It is a tool call of kind `subagent` in
 * the log, whose `content` is `{ subagent: Subagent }`; its id is the launching call's id.
 */
export type Subagent = {
  /** The agent's session id for the sub-agent (a child session). */
  acpSessionId: string
  /** Its role, the sub-agent type ("Explore", "general-purpose"). */
  role?: string
  /** What it was asked to do. */
  prompt?: string
  /** What it answered, once done. */
  reply?: string
  state: 'running' | 'idle' | 'requires_action' | 'unknown'
  /** Why it went idle: `end_turn`, `cancelled`, `error`… */
  stopReason?: string
  error?: string
  /** Seen live: when it started and ended (unknown for history Gloss didn't see). */
  startedAt?: number
  endedAt?: number
  /** What it said and did, in order. */
  feed: SubagentFeedItem[]
}

export type SubagentFeedItem =
  | { type: 'text'; id: string; text: string }
  | { type: 'tool'; id: string; title: string; kind?: string; status: string; content?: unknown }

export type PlanEntry = {
  content: string
  status: 'pending' | 'in_progress' | 'completed'
  priority?: string
}

/** The agent's plan for one turn, shown as a checklist in its thread (SPEC → Plans). */
export type Plan = {
  id: string
  sessionId: string
  /** Where it first appeared in the turn; shares the log's sequence with messages and tool calls. */
  seq: number
  threadId: string | null
  /** The whole plan, as of the agent's latest update. */
  entries: PlanEntry[]
}

export type Anchor =
  /** path [2] = the 3rd top-level list item of the message. */
  | { kind: 'listItem'; path: number[]; text: string }
  /** Offsets into the message's source markdown. */
  | { kind: 'selection'; start: number; end: number; text: string }
  /**
   * Lines of a review session's diff: a line range on one side of a file. `text` is
   * what was selected, `lines` the full text of those lines, to re-find them.
   */
  | { kind: 'line'; file: string; side: 'old' | 'new'; start: number; end: number; text: string; lines: string[] }
  /**
   * A pin on an annotated screenshot in a user message: `image` is the attachment's index,
   * `pin` its number (from 1). `screenshot` numbers the image among the message's
   * screenshots with pins, only when it has several. `text` is "Pin 2: <note>" (or "Pin 2").
   */
  | { kind: 'pin'; image: number; pin: number; screenshot?: number; note: string; text: string }

export type Severity = 'bug' | 'suggestion' | 'nit'

/** What the agent's first pass found at a thread's lines. */
export type Finding = { severity: Severity; title: string; body: string }

export type Thread = {
  id: string
  sessionId: string
  /** The message the anchor lives in (any thread): an agent message, or a user message for a pin; null for a line anchor. */
  anchorMessageId: string | null
  anchor: Anchor
  /** Opened by the agent's first pass. */
  finding?: Finding
  /** Review threads: when the user resolved it. */
  resolvedAt?: number
  /** A fork thread (SPEC → Fork threads): it runs in its own session, a fork of this one. */
  fork?: { sessionId: string }
  createdAt: number
}

/** `outsideProfile`: the agent isn't in the window's profile, so it can't start sessions there (SPEC → Profiles). */
export type AgentInfo = { id: string; name: string; available?: boolean; setupMessage?: string; outsideProfile?: true }

/**
 * A folder Gloss groups sessions by: its name, and where it is (the parent folder, with
 * the home folder shortened to ~).
 */
/** `chats`: the built-in Chats project (SPEC → Chats), whose sessions work in the second brain vault, null when none is set. */
export type Project = { path: string; name: string; where: string; chats?: { vault: string | null } }

/** A paired phone (SPEC → Remote and mobile). */
export type Device = { id: string; name: string; createdAt: number; lastUsedAt: number | null; notifications: boolean }

/** One of the agent's own sessions for a folder that Gloss has no record of yet. */
/** `cwd`: the folder it works in, when the agent says (one of the project's worktrees, say). */
export type AgentSession = { acpSessionId: string; title: string; updatedAt?: string; cwd?: string }

export type ModelOption = { value: string; name: string; description?: string }

/** One of the agent's select config options (model, effort), flattened. */
export type ConfigChoice = { configId: string; current: string; options: ModelOption[] }

export type SlashCommand = { name: string; description: string; hint?: string }

/** One plan usage window, e.g. Claude's 5-hour or weekly limit. */
export type RateLimit = {
  /** The agent's name for the window, e.g. "five_hour", "seven_day", "seven_day_opus". */
  window: string
  status: 'allowed' | 'warning' | 'rejected'
  /** Percent used, when the agent says (Claude Code only does near the limit). */
  utilization?: number
  /** When the window resets, ms since the epoch. */
  resetsAt?: number
}

/** Plan usage the popup asks the agent for (Claude's /usage or Codex's /status data). */
export type PlanUsage = {
  /** The subscription, e.g. "Pro"; null without one. */
  plan: string | null
  /** False when plan limits don't apply (an API key, Bedrock, Vertex). */
  available: boolean
  /** Each window with a known percentage: "Session limit", "Weekly · all models", per model. */
  limits: { label: string; percent: number; resetsAt: number | null }[]
  /** Usage past the plan limits, when turned on. */
  extraUsage: { percent: number | null } | null
  /** The profile's active account for the agent, whose usage this is (SPEC → Profiles). */
  account?: string
  /** An API key or cloud account: billed per token, with no plan limits. */
  perToken?: true
}

/** A session waiting for a usage limit reset to send "Continue where you left off." (SPEC → Turn notes). */
export type ScheduledContinue = {
  threadId: string | null
  /** When Gloss will send the continuation prompt, ms since the epoch. */
  resumeAt: number
  /** True when scheduled automatically by the global setting; false when scheduled manually by the user. */
  automatic: boolean
}

/** What the agent reports about a session while it is attached: shown in the status line. */
export type SessionLive = {
  /** The session's ACP session is live on a running agent. */
  attached: boolean
  /** The agent's model config option, if it has one. */
  model: ConfigChoice | null
  /** The agent's effort config option (category thought_level), if the model has one. */
  effort: ConfigChoice | null
  commands: SlashCommand[]
  /** Context window use, from the agent's usage updates. */
  usage: { used: number; size: number; cost?: { amount: number; currency: string } } | null
  /** Plan usage limits, per window, when the agent reports them (Claude Code does, in usage updates). */
  rateLimits: RateLimit[]
  /** The agent's session modes (SPEC → Permission modes); null if it reports none. */
  modes: SessionModes | null
  /** Gloss answers the agent's permission requests itself instead of asking (bypass mode, or the user's pick). */
  autoApprove: boolean
  /** What the agent accepts in a prompt besides text. */
  accepts: { image: boolean; file: boolean }
  /** The agent takes messages into a running turn (SPEC → Steer). */
  steering: boolean
}

export type SessionModes = {
  current: string
  options: ModelOption[]
  /** The agent's mode that skips permission checks, when it offers one. */
  bypass: string | null
}

export type AuthMethodInfo = {
  id: string
  name: string
  description?: string
  /** 'agent': the agent signs in itself. 'terminal': Gloss runs a login command in a terminal. */
  kind: 'agent' | 'terminal'
}
