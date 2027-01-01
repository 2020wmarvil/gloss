import { IPC, type GlossApi, type GlossEvent } from './ipc'

/** How the API reaches the main process: IPC in a window's preload, the bridge's WebSocket on a phone. */
export type ApiTransport = {
  invoke(channel: string, ...args: unknown[]): Promise<never>
  send(channel: string, ...args: unknown[]): void
  onEvent(listener: (event: GlossEvent) => void): () => void
  pathFor(file: File): string
}

/** The API a window's preload exposes as `window.gloss`, and the phone client builds over the bridge. */
export function makeApi(t: ApiTransport): GlossApi {
  // Called through the transport, which may be a class instance.
  const invoke = (channel: string, ...args: unknown[]): Promise<never> => t.invoke(channel, ...args)
  const send = (channel: string, ...args: unknown[]): void => t.send(channel, ...args)
  return {
    plugins: {
      list: () => invoke(IPC.pluginsList),
      readFile: (id, path) => invoke(IPC.pluginsReadFile, id, path),
      enable: (id, agentId, enabled) => invoke(IPC.pluginsEnable, id, agentId, enabled),
      setSkillDirectory: (agentId, directory) => invoke(IPC.pluginsSetSkillDirectory, agentId, directory),
      refresh: (agentId) => invoke(IPC.pluginsRefresh, agentId),
      openInEditor: (id, path) => invoke(IPC.pluginsOpenInEditor, id, path),
      openFolder: (id) => invoke(IPC.pluginsOpenFolder, id)
    },
    confirmClose: (requestId, close) => invoke(IPC.confirmClose, requestId, close),
    updates: {
      state: () => invoke(IPC.updatesState),
      check: () => invoke(IPC.updatesCheck),
      restart: () => invoke(IPC.updatesRestart)
    },
    composer: {
      shell: (id, command) => invoke(IPC.composerShell, id, command),
      cancelShell: (id) => invoke(IPC.composerCancelShell, id),
      contexts: (id, query) => invoke(IPC.composerContexts, id, query),
      attach: (id, item) => invoke(IPC.composerAttach, id, item),
      editDraft: (text) => invoke(IPC.composerEditDraft, text)
    },
    readMarkdownImage: (src, cwd) => invoke(IPC.readMarkdownImage, src, cwd),
    openFileLink: (href) => invoke(IPC.openFileLink, href),
    search: (request) => invoke(IPC.search, request),
    profiles: {
      state: () => invoke(IPC.profilesState),
      switch: (id) => invoke(IPC.profilesSwitch, id),
      setActive: (profileId, agent, accountId) => invoke(IPC.profilesSetActive, profileId, agent, accountId),
      create: (name, color) => invoke(IPC.profilesCreate, name, color),
      rename: (id, name) => invoke(IPC.profilesRename, id, name),
      recolor: (id, color) => invoke(IPC.profilesRecolor, id, color),
      delete: (id) => invoke(IPC.profilesDelete, id),
      newAccountId: (profileId, name) => invoke(IPC.profilesNewAccountId, profileId, name),
      secrets: (profileId, accountId) => invoke(IPC.profilesSecrets, profileId, accountId),
      saveAccount: (profileId, agent, draft) => invoke(IPC.profilesSaveAccount, profileId, agent, draft),
      removeAccount: (profileId, agent, accountId) => invoke(IPC.profilesRemoveAccount, profileId, agent, accountId),
      signIn: (profileId, agent, accountId) => invoke(IPC.profilesSignIn, profileId, agent, accountId),
      signOut: (profileId, agent, accountId) => invoke(IPC.profilesSignOut, profileId, agent, accountId),
      accountStatus: (profileId, agent, accountId) => invoke(IPC.profilesAccountStatus, profileId, agent, accountId)
    },
    agents: {
      list: () => invoke(IPC.agentsList),
      rateLimits: () => invoke(IPC.agentsRateLimits),
      testOpenCode: (executable) => invoke(IPC.agentsTestOpenCode, executable),
      testProfile: (profile) => invoke(IPC.agentsTestProfile, profile)
    },
    projects: {
      list: () => invoke(IPC.projectsList),
      open: () => invoke(IPC.projectsOpen),
      agentSessions: (path, agentId, signIn) => invoke(IPC.projectsAgentSessions, path, agentId, signIn === true),
      delete: (path, options) => invoke(IPC.projectsDelete, path, options ?? {}),
      githubRepos: () => invoke(IPC.projectsGithubRepos),
      clone: (repo) => invoke(IPC.projectsClone, repo),
      cloneToProjectsFolder: (repo) => invoke(IPC.projectsCloneToProjectsFolder, repo),
      folder: () => invoke(IPC.projectsFolder),
      create: (name) => invoke(IPC.projectsCreate, name),
      createAt: () => invoke(IPC.projectsCreateAt)
    },
    history: () => invoke(IPC.history),
    sessions: {
      rewindPoints: (id) => invoke(IPC.sessionsRewindPoints, id),
      rewind: (id, messageId) => invoke(IPC.sessionsRewind, id, messageId),
      list: () => invoke(IPC.sessionsList),
      create: (cwd, agentId, options) => invoke(IPC.sessionsCreate, cwd, agentId, options),
      createInWorktree: (project, agentId, options) => invoke(IPC.sessionsCreateInWorktree, project, agentId, options),
      createIn: (project, path, agentId, options) => invoke(IPC.sessionsCreateIn, project, path, agentId, options),
      createReview: (cwd, agentId, baseRef, headRef, project) => invoke(IPC.sessionsCreateReview, cwd, agentId, baseRef, headRef, project),
      runReview: (id) => invoke(IPC.sessionsRunReview, id),
      reviewRefs: (id) => invoke(IPC.sessionsReviewRefs, id),
      openReviewFile: (id, path, how, line) => invoke(IPC.sessionsOpenReviewFile, id, path, how, line),
      setReviewRange: (id, baseRef, headRef) => invoke(IPC.sessionsSetReviewRange, id, baseRef, headRef),
      reviewDiff: (id) => invoke(IPC.sessionsReviewDiff, id),
      reviewFile: (id, path) => invoke(IPC.sessionsReviewFile, id, path),
      import: (cwd, agentId, acpSessionId, title, listedAt, project) =>
        invoke(IPC.sessionsImport, cwd, agentId, acpSessionId, title, listedAt, project),
      open: (id) => invoke(IPC.sessionsOpen, id),
      image: (messageId, index) => invoke(IPC.sessionsImage, messageId, index),
      refresh: (id) => invoke(IPC.sessionsRefresh, id),
      rename: (id, title) => invoke(IPC.sessionsRename, id, title),
      restart: (id) => invoke(IPC.sessionsRestart, id),
      delete: (id) => invoke(IPC.sessionsDelete, id),
      setChoice: (id, kind, value) => invoke(IPC.sessionsSetChoice, id, kind, value),
      setMode: (id, modeId) => invoke(IPC.sessionsSetMode, id, modeId),
      setAutoApprove: (id, on) => invoke(IPC.sessionsSetAutoApprove, id, on),
      setIncognito: (id, on) => invoke(IPC.sessionsSetIncognito, id, on),
      copyMarkdown: (id, threadId) => invoke(IPC.sessionsCopyMarkdown, id, threadId),
      markdown: (id, threadId) => invoke(IPC.sessionsMarkdown, id, threadId),
      saveMarkdown: (id, threadId) => invoke(IPC.sessionsSaveMarkdown, id, threadId),
      openFolder: (id) => invoke(IPC.sessionsOpenFolder, id),
      openObsidian: (id) => invoke(IPC.sessionsOpenObsidian, id),
      planUsage: (id) => invoke(IPC.sessionsPlanUsage, id)
    },
    worktrees: {
      list: (project) => invoke(IPC.worktreesList, project),
      remove: (project, path) => invoke(IPC.worktreesRemove, project, path)
    },
    git: {
      status: (cwd, sessionId) => invoke(IPC.gitStatus, cwd, sessionId),
      pullRequest: (cwd) => invoke(IPC.gitPullRequest, cwd)
    },
    threads: {
      create: (sessionId, anchorMessageId, anchor) =>
        invoke(IPC.threadsCreate, sessionId, anchorMessageId, anchor),
      fork: (sessionId, anchorMessageId, anchor) => invoke(IPC.threadsFork, sessionId, anchorMessageId, anchor),
      openFork: (forkSessionId) => invoke(IPC.threadsOpenFork, forkSessionId),
      resolve: (sessionId, threadId, resolved) => invoke(IPC.threadsResolve, sessionId, threadId, resolved)
    },
    send: (sessionId, text, threadId, attachments, fromThread) =>
      invoke(IPC.send, sessionId, text, threadId, attachments, fromThread ?? null),
    steer: (sessionId, text, threadId, attachments) =>
      invoke(IPC.steer, sessionId, text, threadId, attachments),
    retry: (sessionId, messageId) => invoke(IPC.retry, sessionId, messageId),
    continueAtLimit: {
      schedule: (sessionId, threadId, resumeAt) => invoke(IPC.continueSchedule, sessionId, threadId, resumeAt),
      cancel: (sessionId) => invoke(IPC.continueCancel, sessionId)
    },
    cancel: (sessionId) => invoke(IPC.cancel, sessionId),
    stopSubagent: (sessionId, launchId) => invoke(IPC.stopSubagent, sessionId, launchId),
    setBadge: (badge) => send(IPC.setBadge, badge),
    capture: {
      start: () => invoke(IPC.captureStart),
      shortcutStatus: () => invoke(IPC.captureShortcutStatus),
      pauseShortcut: (paused) => invoke(IPC.capturePauseShortcut, paused)
    },
    annotate: {
      open: (request) => invoke(IPC.annotateOpen, request),
      initial: () => invoke(IPC.annotateInitial),
      finish: (result) => invoke(IPC.annotateFinish, result),
      minimize: () => send(IPC.annotateMinimize),
      toggleMaximize: () => send(IPC.annotateToggleMaximize)
    },
    requests: {
      answer: (sessionId, requestId, answer) => invoke(IPC.requestsAnswer, sessionId, requestId, answer)
    },
    queue: {
      edit: (sessionId, id, text) => invoke(IPC.queueEdit, sessionId, id, text),
      remove: (sessionId, id) => invoke(IPC.queueRemove, sessionId, id),
      resume: (sessionId) => invoke(IPC.queueResume, sessionId)
    },
    auth: {
      signIn: (agentId, methodId) => invoke(IPC.authSignIn, agentId, methodId),
      dismiss: (agentId) => invoke(IPC.authDismiss, agentId)
    },
    files: {
      pathFor: (file) => t.pathFor(file)
    },
    settings: {
      previewMcpImport: (source) => invoke(IPC.settingsPreviewMcpImport, source),
      get: () => invoke(IPC.settingsGet),
      update: (patch) => invoke(IPC.settingsUpdate, patch),
      openFile: () => invoke(IPC.settingsOpenFile),
      pickFolder: (key) => invoke(IPC.settingsPickFolder, key),
      chimes: () => invoke(IPC.settingsChimes),
      importChime: () => invoke(IPC.settingsImportChime),
      openChimes: () => invoke(IPC.settingsOpenChimes),
      chimeSound: () => invoke(IPC.settingsChimeSound)
    },
    windows: {
      popOut: (sessionId, state) => invoke(IPC.windowsPopOut, sessionId, state),
      popIn: (state) => invoke(IPC.windowsPopIn, state),
      focus: (sessionId) => invoke(IPC.windowsFocus, sessionId),
      list: () => invoke(IPC.windowsList),
      initial: () => invoke(IPC.windowsInitial),
      toMain: (action) => send(IPC.windowsToMain, action)
    },
    phone: {
      status: () => invoke(IPC.phoneStatus),
      retry: () => invoke(IPC.phoneRetry),
      pair: () => invoke(IPC.phonePair),
      cancelPairing: () => invoke(IPC.phoneCancelPairing),
      removeDevice: (id) => invoke(IPC.phoneRemoveDevice, id)
    },
    onEvent: (listener) => t.onEvent(listener)
  }
}
