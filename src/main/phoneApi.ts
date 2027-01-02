import { AsyncLocalStorage } from 'node:async_hooks'
import { IPC } from '../shared/ipc'

const phoneCalls = new AsyncLocalStorage<string>()

/** The paired phone whose call is running, if a phone's call is (SPEC → Profiles: a phone keeps its own profile). */
export function callingPhone(): string | undefined {
  return phoneCalls.getStore()
}

/**
 * The calls a paired phone may make, by IPC channel (SPEC → Remote and mobile). Not settings, capture,
 * sign-in, MCP import, anything that opens a file, folder or editor on the desktop, disk exports,
 * windows or the badge: a phone runs the same handlers a window does, but only these.
 */
export const PHONE_CHANNELS: ReadonlySet<string> = new Set([
  IPC.profilesState,
  IPC.profilesSwitch,
  IPC.profilesSetActive,
  IPC.agentsList,
  IPC.agentsRateLimits,
  IPC.projectsList,
  IPC.projectsGithubRepos,
  IPC.projectsCloneToProjectsFolder,
  IPC.projectsFolder,
  IPC.projectsCreate,
  IPC.sessionsList,
  IPC.sessionsCreate,
  IPC.sessionsCreateInWorktree,
  IPC.sessionsOpen,
  IPC.sessionsRefresh,
  IPC.sessionsRename,
  IPC.sessionsRestart,
  IPC.sessionsDelete,
  IPC.sessionsMarkdown,
  IPC.sessionsRewindPoints,
  IPC.sessionsRewind,
  IPC.sessionsSetChoice,
  IPC.sessionsSetMode,
  IPC.sessionsSetAutoApprove,
  IPC.sessionsPlanUsage,
  IPC.sessionsCreateReview,
  IPC.sessionsRunReview,
  IPC.sessionsReviewDiff,
  IPC.sessionsReviewFile,
  IPC.sessionsReviewRefs,
  IPC.sessionsSetReviewRange,
  IPC.requestsAnswer,
  IPC.threadsCreate,
  IPC.threadsFork,
  IPC.threadsOpenFork,
  IPC.threadsResolve,
  IPC.history,
  IPC.send,
  IPC.steer,
  IPC.retry,
  IPC.continueSchedule,
  IPC.continueCancel,
  IPC.cancel,
  IPC.stopSubagent,
  IPC.queueEdit,
  IPC.queueRemove,
  IPC.queueResume,
  IPC.readMarkdownImage
])

export type PhoneHandler = (...args: unknown[]) => unknown

/** The handlers shared by windows and phones, filled as the main process registers them. */
export class PhoneApi {
  private readonly handlers = new Map<string, PhoneHandler>()

  add(channel: string, handler: PhoneHandler): void {
    if (!PHONE_CHANNELS.has(channel)) throw new Error(`${channel} isn't open to phones`)
    this.handlers.set(channel, handler)
  }

  /**
   * Runs a phone's call. Rejects channels outside the allowlist, whatever was registered. The
   * handler runs knowing which phone called (`callingPhone`): each phone has its own profile.
   */
  async call(channel: string, args: unknown[], deviceId?: string): Promise<unknown> {
    const handler = PHONE_CHANNELS.has(channel) ? this.handlers.get(channel) : undefined
    if (!handler) throw new Error('This isn\'t available from a phone.')
    return deviceId === undefined ? handler(...args) : phoneCalls.run(deviceId, () => handler(...args))
  }
}
