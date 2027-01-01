import type { ContextItem, RewindDraft, RewindPoint, ShellResult } from './composer'
import type { SearchRequest, SearchResponse } from './search'
import type { McpImportPreview, McpImportSource } from './mcp'
import type { ReviewDiff, ReviewRefs } from './review'
import type { RequestAnswer, UserRequest } from './requests'
// The IPC contract between the main process and the renderer.
// Type-only (plus channel names): nothing here may pull runtime code into the sandboxed preload.
import type { GlobalSettings, ProjectSettings } from './settings'
import type {
  AgentInfo,
  AgentSession,
  Anchor,
  Attachment,
  AuthMethodInfo,
  Device,
  Message,
  MessageQueue,
  Plan,
  PlanUsage,
  RateLimit,
  Project,
  ScheduledContinue,
  Session,
  StartOptions,
  SessionLive,
  Thread,
  Worktree,
  ToolCall
} from './types'

export type SettingsState = {
  /** Absolute path of settings.json. */
  path: string
  global: GlobalSettings
  /** Keyed by folder path, as written in the file. */
  projects: Record<string, ProjectSettings>
  /** What is wrong with the file, if its last edit was rejected. The settings above are the last good ones. */
  error: string | null
}

export type SettingsPatch = {
  global?: Partial<GlobalSettings>
  project?: { path: string; values: Partial<ProjectSettings> }
}

export type SessionView = {
  session: Session
  messages: Message[]
  toolCalls: ToolCall[]
  plans: Plan[]
  threads: Thread[]
  /** The running turn, if any. */
  turn: { threadId: string | null } | null
  queue: MessageQueue
  live: SessionLive
  /** Questions and approvals the agent is waiting on (SPEC → Questions and approvals). */
  requests: UserRequest[]
  /** The fork threads' sessions, whose turns, queues and status are their own (SPEC → Fork threads). */
  forks: ForkView[]
  /** The thread of each job running in the background, after its turn ended (SPEC → Background jobs). */
  background: (string | null)[]
  /** Active wait-and-continue countdown after a usage limit, if any. */
  scheduledContinue?: ScheduledContinue | null
}

/** A fork thread's own session, as the session's view has it. Its log is in the session's. */
export type ForkView = {
  threadId: string
  sessionId: string
  running: boolean
  /** It has a job running in the background. */
  background: boolean
  queue: MessageQueue
  live: SessionLive
  requests: UserRequest[]
  scheduledContinue?: ScheduledContinue | null
}

export type GitStatus = {
  perforce?: boolean
  tooltip?: string
  notOpened?: number | null
  branch: string
  dirty: boolean
  /** The branch's upstream on GitHub; null if it has none or the remote isn't on github.com. */
  url: string | null
}

/** The GitHub pull request for a folder's branch, from `gh pr view`. */
export type PullRequest = {
  number: number
  title: string
  url: string
  state: 'open' | 'draft' | 'merged' | 'closed'
  /** Combined result of its checks; null if it has none. */
  checks: 'passing' | 'failing' | 'pending' | null
  review: 'approved' | 'changes requested' | 'review required' | null
  /** The branch it merges into, e.g. "main". */
  baseRef: string
}

/**
 * `queued`: a turn was running, so the message was queued instead of sent.
 * `steered`: the message was injected into the running turn.
 * `cleared`: it was `/clear`, which Gloss ran itself.
 */
export type TurnResult = { stopReason?: string; error?: string; queued?: true; steered?: true; cleared?: true }

export type AuthResult = { ok: true } | { ok: false; error: string }

export type OpenCodeStatus = {
  available: boolean
  executable: string | null
  version: string | null
  error: string | null
}

export type AgentProfileStatus = {
  available: boolean
  version: string | null
  error: string | null
  capabilities: { resume: boolean; discovery: boolean; steering: boolean; images: boolean; context: boolean } | null
}

/** Settings → Phone (SPEC → Remote and mobile). */
export type PhoneStatus = {
  /** `starting`: checking Tailscale and getting the certificate. */
  state: 'off' | 'starting' | 'on' | 'error'
  /** What went wrong and what to do, in `error`. */
  error: string | null
  /** The address phones use, e.g. `https://my-pc.tail1234.ts.net:8443`. */
  origin: string | null
  machine: string | null
  ip: string | null
  certExpiresAt: number | null
  /** The daily renewal failed; the certificate still works until `certExpiresAt`. */
  certWarning: string | null
  /** The open pairing code: its link and the QR code for it (an SVG data URL). */
  pairing: { url: string; qr: string; expiresAt: number } | null
  devices: (Device & { connected: boolean })[]
}

/**
 * On a fork thread's session's events (its turns, queue, status and requests keep its own
 * id): the session and thread it shows as (SPEC → Fork threads).
 */
export type ForkOf = { sessionId: string; threadId: string }

/** Gloss's own updates (SPEC → Shipping). */
export type UpdateState = {
  /** The running version. */
  version: string
  /** `unsupported`: a development build, or macOS (unsigned builds can't update themselves). */
  status: 'unsupported' | 'idle' | 'checking' | 'current' | 'downloading' | 'ready' | 'error'
  reason?: 'dev' | 'mac'
  /** The version being downloaded or ready to install. */
  next?: string
  percent?: number
  /** When the last check finished (ms). */
  checkedAt?: number
  error?: string
}

export type GlossEvent =
  | { type: 'pluginsChanged' }
  | { type: 'agents'; agents: AgentInfo[] }
  /** An agent's plan limits changed (a report, or a window that reset). */
  | { type: 'rateLimits'; agentId: string; limits: RateLimit[] }
  /** `restart`: restarting to install an update, rather than closing. */
  | { type: 'confirmClose'; requestId: string; working: number; action?: 'restart' }
  | { type: 'updates'; state: UpdateState }
  | { type: 'session'; session: Session }
  /** `deletedOutside`: the agent no longer had it, so Gloss deleted it too (SPEC → Shared sessions). */
  | { type: 'sessionDeleted'; sessionId: string; deletedOutside?: { title: string } }
  /** A project's worktrees changed (one was created or removed, or a session in one was deleted). */
  | { type: 'worktrees'; project: string }
  /** The project list changed: one was added (from a window or a phone), or the second brain setting. */
  | { type: 'projects' }
  /** The profiles, the current one, or an account's status changed (SPEC → Profiles). */
  | { type: 'profiles'; state: import('./profiles').ProfilesState }
  /** `/clear` emptied the session: its messages, tool calls and threads are gone. */
  | { type: 'sessionCleared'; sessionId: string }
  | { type: 'sessionRewound'; sessionId: string }
  /** The log was synced from the agent's copy: reload it (SPEC → Shared sessions). */
  | { type: 'sessionSynced'; sessionId: string }
  | { type: 'live'; sessionId: string; live: SessionLive; forkOf?: ForkOf }
  /** The user clicked a notification: show this session (and thread). */
  | { type: 'reveal'; sessionId: string; threadId: string | null }
  | { type: 'message'; message: Message }
  /**
   * Streamed text added to the end of a message already sent in full: `text` goes at
   * `offset`, the message's length before it. Sent instead of the whole message per chunk.
   */
  | { type: 'messageText'; sessionId: string; messageId: string; threadId: string | null; offset: number; text: string }
  /** A steered message that didn't get into the turn (SPEC → Steer). */
  | { type: 'messageDeleted'; sessionId: string; messageId: string }
  | { type: 'toolCall'; toolCall: ToolCall }
  /** A plan was reported, or its entries changed (SPEC → Plans). */
  | { type: 'plan'; plan: Plan }
  | { type: 'thread'; thread: Thread }
  | { type: 'turnStart'; sessionId: string; threadId: string | null; forkOf?: ForkOf }
  | {
      type: 'turnEnd'
      sessionId: string
      threadId: string | null
      forkOf?: ForkOf
      stopReason?: string
      error?: string
      /** Recovery offered on the failed-turn notice. */
      recovery?: {
        messageId: string
        action: 'signIn' | 'retry'
        /** Present when a supported agent failed due to a usage limit. */
        usageLimit?: { resetsAt?: number; scheduled?: true }
      }
      /** A queued message starts right away. */
      continues?: true
      /** Background jobs are still running: the agent's work isn't over. */
      jobsRunning?: true
    }
  /** The session's scheduled continuation after a usage limit changed. */
  | { type: 'scheduledContinue'; sessionId: string; scheduled: ScheduledContinue | null; forkOf?: ForkOf }
  /** The session's background jobs changed: the thread of each one (SPEC → Background jobs). */
  | { type: 'background'; sessionId: string; threads: (string | null)[]; forkOf?: ForkOf }
  | { type: 'queue'; sessionId: string; queue: MessageQueue; forkOf?: ForkOf }
  /** The questions and approvals the session's agent is waiting on changed. */
  | { type: 'requests'; sessionId: string; requests: UserRequest[]; forkOf?: ForkOf }
  /** Something the user should know that is not part of the conversation, shown in `threadId`. */
  | { type: 'notice'; sessionId: string; threadId: string | null; text: string }
  /** The window went full screen (F11): show how to leave it. */
  | { type: 'fullScreen' }
  /** Annotation window: it was maximized or restored, for its maximize button. */
  | { type: 'annotateMaximized'; maximized: boolean }
  | { type: 'authRequired'; agentId: string; agentName: string; methods: AuthMethodInfo[] }
  | { type: 'authResolved'; agentId: string }
  | { type: 'settings'; state: SettingsState }
  /** Settings → Phone changed: the bridge, pairing or devices. Desktop only. */
  | { type: 'phone'; status: PhoneStatus }
  /** The global capture shortcut was pressed (SPEC → Visual feedback). */
  | { type: 'captureShortcut' }
  /** The sessions popped out into their own windows, and the one whose window is focused (SPEC → Session windows). */
  | { type: 'windows'; popped: string[]; focused: string | null }
  /** Main window only: a session window was returned to it, with what it showed. */
  | { type: 'popIn'; sessionId: string; state: PaneState }
  /** Main window only: a shortcut pressed in a session window that acts in the main window. */
  | { type: 'mainAction'; action: MainAction }

/** What a session's view shows, carried when it moves between windows (SPEC → Session windows). */
export type PaneState = {
  /** The side panel's thread; null for the overview (or a review's general conversation). */
  threadId: string | null
  sideOpen: boolean
  /** A review's side panel shows its general conversation. */
  general: boolean
  sideTab: 'threads' | 'queue' | 'subagents'
  /** A review's expanded files. */
  expandedFiles: string[]
  /** The session's unsent composer drafts, by draft key. */
  drafts: Record<string, { text: string; attachments: Attachment[] }>
  /** Where its logs and diff are scrolled, by scroller: the bottom, or an element and how far past its top. */
  scroll: Record<string, { bottom: true } | { id: string; block?: string; offset: number }>
}

/** Shortcuts a session window hands to the main window. */
export type MainAction =
  | { kind: 'search' }
  | { kind: 'newSession' }
  /** `Ctrl+Shift+D`: a review of the project's branch with the default agent. */
  | { kind: 'review' }
  | { kind: 'settings' }
  | { kind: 'cycleSession'; back: boolean }
  /** **New review** in a popped-out review: the fresh draft opens in the main window. */
  | { kind: 'newReview'; sessionId: string }
  /** **Review changes** (or `Ctrl+Shift+D`) in a popped-out session: a review of its folder; `path`: a draft review switching folder. */
  | { kind: 'reviewFolder'; sessionId: string; path?: string }

export type GlossApi = {
  plugins: import('./plugins').PluginApi
  confirmClose(requestId: string, close: boolean): Promise<void>
  updates: {
    state(): Promise<UpdateState>
    /** Checks now, reporting a failure (unlike background checks). */
    check(): Promise<UpdateState>
    /** Restarts into the downloaded update, after the close warning if a session is working. */
    restart(): Promise<void>
  }
  composer: {
    shell(sessionId: string, command: string): Promise<ShellResult>
    cancelShell(sessionId: string): Promise<void>
    contexts(sessionId: string, query: string): Promise<ContextItem[]>
    attach(sessionId: string, item: ContextItem): Promise<Attachment>
    editDraft(text: string): Promise<{ text: string }>
  }
  /** Opens an absolute local Markdown file link in the editor, or reveals it without an editor. */
  openFileLink(href: string): Promise<void>
  readMarkdownImage(src: string, cwd?: string): Promise<string>
  search(request: SearchRequest): Promise<SearchResponse>
  /** Profiles and their accounts (SPEC → Profiles). A phone gets only state, switch and setActive. */
  profiles: {
    state(): Promise<import('./profiles').ProfilesState>
    /** The window's profile (a phone's own, on a phone). */
    switch(id: string): Promise<import('./profiles').ProfilesState>
    setActive(profileId: string, agent: string, accountId: string): Promise<import('./profiles').ProfilesState>
    /** A new empty profile; resolves to its id. */
    create(name: string, color: string): Promise<string>
    rename(id: string, name: string): Promise<import('./profiles').ProfilesState>
    recolor(id: string, color: string): Promise<import('./profiles').ProfilesState>
    delete(id: string): Promise<import('./profiles').ProfilesState>
    newAccountId(profileId: string, name: string): Promise<string>
    secrets(profileId: string, accountId: string): Promise<import('./profiles').AccountSecretsView>
    saveAccount(profileId: string, agent: string, draft: import('./profiles').AccountDraft): Promise<import('./profiles').ProfilesState>
    removeAccount(profileId: string, agent: string, accountId: string): Promise<import('./profiles').ProfilesState>
    /** Runs the agent's own sign-in in a terminal, in the account's folder; resolves to its status after. */
    signIn(profileId: string, agent: string, accountId: string): Promise<import('./profiles').AccountStatus>
    signOut(profileId: string, agent: string, accountId: string): Promise<import('./profiles').ProfilesState>
    accountStatus(profileId: string, agent: string, accountId: string): Promise<import('./profiles').AccountStatus>
  }
  agents: {
    list(): Promise<AgentInfo[]>
    /** Each agent's plan limits as last reported while Gloss runs, without windows that have reset. */
    rateLimits(): Promise<Record<string, RateLimit[]>>
    testOpenCode(executable: string): Promise<OpenCodeStatus>
    testProfile(profile: import('./agentProfiles').AgentProfile): Promise<AgentProfileStatus>
  }
  projects: {
    list(): Promise<Project[]>
    /** Native folder picker; adds the folder as a project. Resolves to null if cancelled. */
    open(): Promise<Project | null>
    /**
     * The agent's own sessions in the folder that Gloss has no record of. Empty if the agent can't list them.
     * Signed out, it rejects, unless `signIn` (the user's Retry), which asks the user to sign in first.
     */
    agentSessions(path: string, agentId: string, signIn?: boolean): Promise<AgentSession[]>
    /**
     * Deletes the project and its sessions (the agent's copies too). With `folder`, also the sessions of
     * `agents` Gloss never opened, and moves the folder and its Gloss worktrees to the trash.
     * Resolves to a warning if something couldn't be deleted.
     */
    delete(path: string, options?: { folder?: boolean; agents?: string[] }): Promise<string | null>
    /** The signed-in GitHub user's repositories, through `gh`. */
    githubRepos(): Promise<import('./github').GithubRepo[]>
    /** Asks for a parent folder, clones the repository into it and adds it as a project. Resolves to null if cancelled. */
    clone(repo: string): Promise<Project | null>
    /** Clones the repository into the projects folder (no picker, for phones) and adds it as a project. */
    cloneToProjectsFolder(repo: string): Promise<Project>
    /** Where New project and the phone's clones go (the `projectsFolder` setting, else the Desktop folder). */
    folder(): Promise<string>
    /** Makes `<projects folder>/<name>`, runs `git init` there and adds it as a project. Rejects for a bad or taken name. */
    create(name: string): Promise<Project>
    /** Asks for an empty folder (starting in the projects folder), runs `git init` there and adds it as a project. Resolves to null if cancelled. */
    createAt(): Promise<Project | null>
  }
  sessions: {
    list(): Promise<Session[]>
    /** Starts an agent session in `cwd`. Rejects if the agent can't start one. */
    create(cwd: string, agentId: string, options?: StartOptions): Promise<Session>
    /** Starts a session in a new worktree of the project (SPEC → Worktrees). Rejects if git can't create it. */
    createInWorktree(project: string, agentId: string, options?: StartOptions): Promise<Session>
    /** Starts a session in one of the project's worktrees, or the project folder. */
    createIn(project: string, path: string, agentId: string, options?: StartOptions): Promise<Session>
    /**
     * Opens a draft review of the project's branch, or the project's draft again (SPEC →
     * Review sessions). `baseRef` and `headRef` (null: the working tree) start a new one of that range.
     */
    createReview(cwd: string, agentId: string, baseRef?: string, headRef?: string | null, project?: string): Promise<Session>
    /** **Run review**: asks the agent for a summary and its findings; the turn runs on. */
    runReview(id: string): Promise<void>
    /** What a review's dropdowns offer. */
    reviewRefs(id: string): Promise<ReviewRefs>
    /** Opens a file of a review's diff (path from the repository root) in the file manager, or in the external editor at `line`. */
    openReviewFile(id: string, path: string, how: 'reveal' | 'editor', line: number): Promise<void>
    /** Changes what a review compares (`headRef` null: the working tree); resolves with the new diff. */
    setReviewRange(id: string, baseRef: string, headRef: string | null): Promise<ReviewDiff>
    /** A review session's diff, read now. */
    reviewDiff(id: string): Promise<ReviewDiff>
    /** A file of a review's diff as it is now (path from the repository root); null if it can't be shown. */
    reviewFile(id: string, path: string): Promise<string[] | null>
    /**
     * Opens one of the agent's sessions in Gloss: its history becomes the log, placed in threads by its tags.
     * `listedAt` (the agent's `updatedAt` in its listing) stands in for when it was made, so it keeps its place.
     */
    /** `project`: the project folder, when `cwd` is one of its worktrees. */
    import(cwd: string, agentId: string, acpSessionId: string, title: string, listedAt?: string, project?: string): Promise<Session>
    /**
     * Its log and threads. Also resumes the session on the agent in the background, for the status line.
     * Screenshots come without their data (`deferred`); `image` gets one as it is shown (SPEC → Performance).
     */
    open(id: string): Promise<SessionView>
    /** A sent image's data (base64): attachment `index` of the message. */
    image(messageId: string, index: number): Promise<string>
    rewindPoints(id: string): Promise<RewindPoint[]>
    rewind(id: string, messageId: string): Promise<RewindDraft>
    /** Reloads the session if the agent's copy changed elsewhere (SPEC → Shared sessions). */
    refresh(id: string): Promise<void>
    rename(id: string, title: string): Promise<Session>
    restart(id: string): Promise<void>
    /** Deletes it from Gloss and the agent. Resolves to a warning if the agent's copy couldn't be deleted. */
    delete(id: string): Promise<string | null>
    /** Picks the session's model or effort. */
    setChoice(id: string, kind: 'model' | 'effort', value: string): Promise<void>
    /** Switches the session's permission mode (an ACP mode id). */
    setMode(id: string, modeId: string): Promise<void>
    /** Turns Gloss's own approval of permission requests on or off (agents without a bypass mode). */
    setAutoApprove(id: string, on: boolean): Promise<void>
    /** Turns incognito on or off, restarting the session on the agent (SPEC → Incognito chats). */
    setIncognito(id: string, on: boolean): Promise<Session>
    /** Copies the session (or one thread) as markdown to the clipboard. */
    copyMarkdown(id: string, threadId: string | null): Promise<void>
    /** The session (or one thread) as markdown, for a phone to copy to its own clipboard. */
    markdown(id: string, threadId: string | null): Promise<string>
    /** Saves the session (or one thread) as a markdown file. Resolves to false if cancelled. */
    saveMarkdown(id: string, threadId: string | null): Promise<boolean>
    /** Opens the session's folder in the system file manager. Resolves to an error message, or null. */
    openFolder(id: string): Promise<string | null>
    /** Opens the session project's configured Obsidian vault. */
    openObsidian(id: string): Promise<void>
    /** Plan usage from the session's agent, for the usage popup. Null if the agent can't be asked. */
    planUsage(id: string): Promise<PlanUsage | null>
  }
  worktrees: {
    /** The project folder and its worktrees, with the work each holds (SPEC → Worktrees screen). */
    list(project: string): Promise<Worktree[]>
    /** Removes a worktree, its branch and its sessions. Resolves to a warning if some agent copies couldn't be deleted. */
    remove(project: string, path: string): Promise<string | null>
  }
  git: {
    /** The folder's branch and whether it has uncommitted changes; null outside a repo. */
    status(cwd: string, sessionId?: string): Promise<GitStatus | null>
    /** The branch's pull request; null without one, or without `gh` or its login. */
    pullRequest(cwd: string): Promise<PullRequest | null>
  }
  /** The text of the user's messages in every session, newest first, each once (SPEC → Composer → History). */
  history(): Promise<string[]>
  threads: {
    /** Creates the thread for an anchor, or returns the existing one for the same anchor. Line anchors have no message. */
    create(sessionId: string, anchorMessageId: string | null, anchor: Anchor): Promise<Thread>
    /** Creates a fork thread for an anchor (SPEC → Fork threads), or returns the existing thread for the same anchor. */
    fork(sessionId: string, anchorMessageId: string | null, anchor: Anchor): Promise<Thread>
    /** Resumes a fork thread's session as its thread is shown, for its status line. `forkSessionId`: its own session. */
    openFork(forkSessionId: string): Promise<void>
    /** Resolves a review thread, or reopens it. */
    resolve(sessionId: string, threadId: string, resolved: boolean): Promise<Thread>
  }
  /**
   * Resolves when the turn ends, or right away with `queued` if a turn is running (SPEC → Queue).
   * `fromThread`: a main-thread message sent from that thread (SPEC → Send to main).
   */
  send(
    sessionId: string,
    text: string,
    threadId: string | null,
    attachments: Attachment[],
    fromThread?: string | null
  ): Promise<TurnResult>
  /**
   * Injects a message into the running turn, which must be in `threadId` (SPEC → Steer).
   * Sent as usual when idle; queued first if the turn is just ending.
   */
  steer(sessionId: string, text: string, threadId: string | null, attachments: Attachment[]): Promise<TurnResult>
  retry(sessionId: string, messageId: string): Promise<TurnResult>
  continueAtLimit: {
    /** Schedules "Continue where you left off." in `threadId` at `resumeAt` (ms since epoch). */
    schedule(sessionId: string, threadId: string | null, resumeAt: number): Promise<void>
    /** Cancels any pending scheduled continuation on `sessionId`. */
    cancel(sessionId: string): Promise<void>
  }
  cancel(sessionId: string): Promise<void>
  /** Stops one sub-agent, by its card's id (SPEC → Sub-agents). */
  stopSubagent(sessionId: string, launchId: string): Promise<void>
  /** What the taskbar (or dock) badge shows (SPEC → Notifications). */
  setBadge(badge: AppBadge): void
  requests: {
    /** Answers a question or approval. Rejects if it is no longer open. */
    answer(sessionId: string, requestId: string, answer: RequestAnswer): Promise<void>
  }
  queue: {
    /** Replaces a queued message's text. Rejects if it has already been sent. */
    edit(sessionId: string, id: string, text: string): Promise<void>
    remove(sessionId: string, id: string): Promise<void>
    /** Sends the next queued message after the queue paused. */
    resume(sessionId: string): Promise<void>
  }
  auth: {
    signIn(agentId: string, methodId: string): Promise<AuthResult>
    dismiss(agentId: string): Promise<void>
  }
  files: {
    /** The path of a dropped or picked File, if it has one. */
    pathFor(file: File): string
  }
  settings: {
    previewMcpImport(source: McpImportSource): Promise<McpImportPreview>
    get(): Promise<SettingsState>
    /** Writes the changed keys to settings.json, keeping everything else. Rejects if the file isn't valid JSON. */
    update(patch: SettingsPatch): Promise<SettingsState>
    /** Opens settings.json in the system's editor for JSON. Resolves to an error message, or null. */
    openFile(): Promise<string | null>
    /** Native folder picker for a folder setting (`folder` fields); saves the choice. Resolves to null if cancelled. */
    pickFolder(key: string): Promise<SettingsState | null>
    /** The imported chime sounds' file names (SPEC → Notifications). */
    chimes(): Promise<string[]>
    /** Native file picker; copies the chosen sound into Gloss's chimes folder and selects it. Null if cancelled. */
    importChime(): Promise<SettingsState | null>
    /** Opens the chimes folder in the file manager. Resolves to an error message, or null. */
    openChimes(): Promise<string | null>
    /** The selected chime sound's bytes, or null for the built-in chime (none set, missing or too large). */
    chimeSound(): Promise<Uint8Array | null>
  }
  capture: {
    /**
     * Freezes the display under the cursor and opens the region overlay (SPEC → Visual feedback).
     * Resolves to what the user picked, or null if they cancelled.
     */
    start(): Promise<import('./capture').Capture | null>
    /** The capture shortcut registered now (normalized), or null, and why not. */
    shortcutStatus(): Promise<{ shortcut: string | null; error: string | null }>
    /** Lets the settings screen record a new shortcut without the current one taking the keys. */
    pauseShortcut(paused: boolean): Promise<void>
  }
  /** The annotation canvas, in its own window (SPEC → Visual feedback → Annotation canvas). */
  annotate: {
    /** Opens an annotation window; resolves with what was added, or null once it closes without. */
    open(request: import('./capture').AnnotateRequest): Promise<import('./capture').AnnotateResult>
    /** Annotation window: what it opens with. */
    initial(): Promise<import('./capture').AnnotateRequest | null>
    /** Annotation window: hands the result to the window that asked, and closes. */
    finish(result: import('./capture').AnnotateResult): Promise<void>
    /** Annotation window: its own minimize and maximize buttons (it has no title bar). */
    minimize(): void
    toggleMaximize(): void
  }
  /** Session windows (SPEC → Session windows). */
  windows: {
    /** Main window: pops the session out into its own window, or brings its window forward. */
    popOut(sessionId: string, state: PaneState): Promise<void>
    /** Session window: closes it and opens its session in the main window. */
    popIn(state: PaneState): Promise<void>
    /** Brings a popped-out session's window forward; false if it has none. */
    focus(sessionId: string): Promise<boolean>
    list(): Promise<{ popped: string[]; focused: string | null }>
    /** Session window: its session and the state it opened with. */
    initial(): Promise<{ sessionId: string; state: PaneState } | null>
    /** Session window: brings the main window forward to act there. */
    toMain(action: MainAction): void
  }
  /** Subscribe to main-process events. Returns an unsubscribe function. */
  /** Settings → Phone (SPEC → Remote and mobile). Desktop windows only. */
  phone: {
    status(): Promise<PhoneStatus>
    /** Starts the bridge again after an error. */
    retry(): Promise<PhoneStatus>
    pair(): Promise<PhoneStatus>
    cancelPairing(): Promise<PhoneStatus>
    removeDevice(id: string): Promise<PhoneStatus>
  }
  onEvent(listener: (event: GlossEvent) => void): () => void
}

/**
 * The app icon's badge: a finished or failed turn the user hasn't looked at, else working
 * while a turn runs; `unseen` counts the sessions behind the first two (a dock count).
 */
export type AppBadge = { state: 'working' | 'completed' | 'failed' | null; unseen: number }

export const IPC = {
  pluginsList: 'gloss:plugins:list',
  pluginsReadFile: 'gloss:plugins:readFile',
  pluginsEnable: 'gloss:plugins:enable',
  pluginsSetSkillDirectory: 'gloss:plugins:setSkillDirectory',
  pluginsRefresh: 'gloss:plugins:refresh',
  pluginsOpenInEditor: 'gloss:plugins:openInEditor',
  pluginsOpenFolder: 'gloss:plugins:openFolder',
  composerContexts: 'gloss:composerContexts',
  composerShell: 'gloss:composerShell',
  composerCancelShell: 'gloss:composerCancelShell',
  composerAttach: 'gloss:composerAttach',
  composerEditDraft: 'gloss:composerEditDraft:v2',
  openFileLink: 'gloss:openFileLink',
  readMarkdownImage: 'gloss:readMarkdownImage',
  settingsPreviewMcpImport: 'gloss:settings:previewMcpImport',
  search: 'gloss:search',
  agentsList: 'gloss:agents:list',
  agentsRateLimits: 'gloss:agents:rateLimits',
  agentsTestOpenCode: 'gloss:agents:testOpenCode',
  agentsTestProfile: 'gloss:agents:testProfile',
  projectsList: 'gloss:projects:list',
  projectsOpen: 'gloss:projects:open',
  projectsAgentSessions: 'gloss:projects:agentSessions',
  projectsDelete: 'gloss:projects:delete',
  projectsGithubRepos: 'gloss:projects:githubRepos',
  projectsClone: 'gloss:projects:clone',
  projectsCloneToProjectsFolder: 'gloss:projects:cloneToProjectsFolder',
  projectsFolder: 'gloss:projects:folder',
  projectsCreate: 'gloss:projects:create',
  projectsCreateAt: 'gloss:projects:createAt',
  sessionsList: 'gloss:sessions:list',
  sessionsCreate: 'gloss:sessions:create',
  sessionsCreateInWorktree: 'gloss:sessions:createInWorktree',
  sessionsCreateIn: 'gloss:sessions:createIn',
  worktreesList: 'gloss:worktrees:list',
  worktreesRemove: 'gloss:worktrees:remove',
  sessionsCreateReview: 'gloss:sessions:createReview',
  sessionsRunReview: 'gloss:sessions:runReview',
  sessionsReviewDiff: 'gloss:sessions:reviewDiff',
  sessionsReviewFile: 'gloss:sessions:reviewFile',
  sessionsReviewRefs: 'gloss:sessions:reviewRefs',
  sessionsOpenReviewFile: 'gloss:sessions:openReviewFile',
  sessionsSetReviewRange: 'gloss:sessions:setReviewRange',
  sessionsImport: 'gloss:sessions:import',
  sessionsOpen: 'gloss:sessions:open',
  sessionsImage: 'gloss:sessions:image',
  sessionsRewindPoints: 'gloss:sessions:rewindPoints',
  sessionsRewind: 'gloss:sessions:rewind',
  sessionsRefresh: 'gloss:sessions:refresh',
  sessionsRename: 'gloss:sessions:rename',
  sessionsRestart: 'gloss:sessions:restart',
  sessionsDelete: 'gloss:sessions:delete',
  sessionsSetChoice: 'gloss:sessions:setChoice',
  sessionsSetMode: 'gloss:sessions:setMode',
  sessionsSetAutoApprove: 'gloss:sessions:setAutoApprove',
  sessionsSetIncognito: 'gloss:sessions:setIncognito',
  requestsAnswer: 'gloss:requests:answer',
  sessionsCopyMarkdown: 'gloss:sessions:copyMarkdown',
  sessionsMarkdown: 'gloss:sessions:markdown',
  sessionsSaveMarkdown: 'gloss:sessions:saveMarkdown',
  sessionsOpenFolder: 'gloss:sessions:openFolder',
  sessionsOpenObsidian: 'gloss:sessions:openObsidian',
  sessionsPlanUsage: 'gloss:sessions:planUsage',
  gitStatus: 'gloss:git:status',
  gitPullRequest: 'gloss:git:pullRequest',
  threadsCreate: 'gloss:threads:create',
  threadsFork: 'gloss:threads:fork',
  threadsOpenFork: 'gloss:threads:openFork',
  threadsResolve: 'gloss:threads:resolve',
  history: 'gloss:history',
  send: 'gloss:send',
  steer: 'gloss:steer',
  retry: 'gloss:retry',
  continueSchedule: 'gloss:continue:schedule',
  continueCancel: 'gloss:continue:cancel',
  cancel: 'gloss:cancel',
  stopSubagent: 'gloss:stopSubagent',
  setBadge: 'gloss:setBadge',
  queueEdit: 'gloss:queue:edit',
  queueRemove: 'gloss:queue:remove',
  queueResume: 'gloss:queue:resume',
  authSignIn: 'gloss:auth:signIn',
  authDismiss: 'gloss:auth:dismiss',
  settingsGet: 'gloss:settings:get',
  settingsUpdate: 'gloss:settings:update',
  settingsOpenFile: 'gloss:settings:openFile',
  settingsPickFolder: 'gloss:settings:pickFolder',
  settingsChimes: 'gloss:settings:chimes',
  settingsImportChime: 'gloss:settings:importChime',
  settingsOpenChimes: 'gloss:settings:openChimes',
  settingsChimeSound: 'gloss:settings:chimeSound',
  captureStart: 'gloss:capture:start',
  captureShortcutStatus: 'gloss:capture:shortcutStatus',
  capturePauseShortcut: 'gloss:capture:pauseShortcut',
  annotateOpen: 'gloss:annotate:open',
  annotateInitial: 'gloss:annotate:initial',
  annotateFinish: 'gloss:annotate:finish',
  annotateMinimize: 'gloss:annotate:minimize',
  annotateToggleMaximize: 'gloss:annotate:toggleMaximize',
  windowsPopOut: 'gloss:windows:popOut',
  windowsPopIn: 'gloss:windows:popIn',
  windowsFocus: 'gloss:windows:focus',
  windowsList: 'gloss:windows:list',
  windowsInitial: 'gloss:windows:initial',
  windowsToMain: 'gloss:windows:toMain',
  confirmClose: 'gloss:confirmClose',
  updatesState: 'gloss:updates:state',
  updatesCheck: 'gloss:updates:check',
  updatesRestart: 'gloss:updates:restart',
  phoneStatus: 'gloss:phone:status',
  phoneRetry: 'gloss:phone:retry',
  phonePair: 'gloss:phone:pair',
  phoneCancelPairing: 'gloss:phone:cancelPairing',
  phoneRemoveDevice: 'gloss:phone:removeDevice',
  profilesState: 'gloss:profiles:state',
  profilesSwitch: 'gloss:profiles:switch',
  profilesSetActive: 'gloss:profiles:setActive',
  profilesCreate: 'gloss:profiles:create',
  profilesRename: 'gloss:profiles:rename',
  profilesRecolor: 'gloss:profiles:recolor',
  profilesDelete: 'gloss:profiles:delete',
  profilesNewAccountId: 'gloss:profiles:newAccountId',
  profilesSecrets: 'gloss:profiles:secrets',
  profilesSaveAccount: 'gloss:profiles:saveAccount',
  profilesRemoveAccount: 'gloss:profiles:removeAccount',
  profilesSignIn: 'gloss:profiles:signIn',
  profilesSignOut: 'gloss:profiles:signOut',
  profilesAccountStatus: 'gloss:profiles:accountStatus',
  event: 'gloss:event'
} as const
