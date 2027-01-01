import { bindingFor, matchesBinding, isMac } from '../shared/commands'
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, statSync } from 'node:fs'
import { mkdir, stat, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { app, BrowserWindow, clipboard, dialog, globalShortcut, ipcMain, Menu, nativeImage, nativeTheme, Notification, powerMonitor, powerSaveBlocker, screen, shell, type WebContents } from 'electron'
import { IPC, type AppBadge, type GlossEvent, type MainAction, type OpenCodeStatus, type PaneState } from '../shared/ipc'
import type { Anchor, Attachment, Pin, PlanUsage, Project, Session, StartOptions } from '../shared/types'
import type { AnswerValue, RequestAnswer } from '../shared/requests'
import { AgentConnection } from './acp'
import { agentEnv, getAgentConfig, listAgents, type AgentConfig } from './agents'
import { Store } from './db'
import type { SearchRequest } from '../shared/search'
import { toMarkdown } from './export'
import { gitStatus, pullRequest } from './git'
import { perforceWorkspace, perforceStatus, PerforceError, hasPerforceConfig } from './perforce'
import { perforceRange } from '../shared/perforce'
import { cloneRepo, listRepos } from './github'
import { createProject, initProject, projectsFolder } from './newProject'
import { SessionManager } from './sessions'
import { McpAskChannel } from './mcpAsk'
import { BADGE_LABEL, BADGE_SIZE, badgePixels } from './badge'
import { patchArg, SettingsFile } from './settings'
import { importChime, listChimes, readChime } from './chimes'
import { editorArgs, launchEditor } from './openFile'
import { fileLink, isHtmlFile, isMediaFile } from '../shared/fileLink'
import { readMarkdownImage } from './markdownImage'
import { callingPhone, PhoneApi, type PhoneHandler } from './phoneApi'
import { parseDraft, ProfilesService } from './profilesService'
import { PhoneService } from './phone'
import { registerComposerIpc } from './composerIpc'
import { takeForeground } from './foreground'
import { runInTerminal } from './terminal'
import { registerCaptureIpc, startCapture, updateCaptureBindings } from './capture'
import type { AnnotateRequest, AnnotateResult } from '../shared/capture'
import { normalizeShortcut } from '../shared/shortcut'
import { fetchClaudeUsage, UsageSource } from './usage'
import { fetchCodexUsage } from './codex-usage'
import { AgentClis, type CliKind } from './agentCli'
import { autoUpdater } from 'electron-updater'
import { Updates } from './updates'
import { DEFAULT_CAPTURE_SHORTCUT, DEFAULT_EXTERNAL_EDITOR, AUDIO_EXTENSIONS, projectSettings, SETTING_FIELDS, type GlobalSettings } from '../shared/settings'
import { obsidianUri } from '../shared/obsidian'
import { chatsFolder, ownVaultName } from '../shared/chats'
import { previewMcpImport } from './mcp-import'
import { OpenCodeSupport } from './opencode'
import { CustomAgentSupport } from './customAgents'
import { Credentials, takeSecrets } from './credentials'
import { Accounts, withAccountEnv } from './accounts'
import { CurrentProfile, initialProfiles } from './profileSetup'
import { activeAccount, DEFAULT_PROFILE_COLOR, DEFAULT_PROFILE_ID, parseRun, profileMcpServers, profilePlugins, profileSecondBrain, runId, type Profile } from '../shared/profiles'
import { PluginLibrary } from './plugins'
import { PluginRefresh } from './pluginRefresh'
import { AgentAvailability } from './agentAvailability'
import { customAgentError, type CustomAgent } from '../shared/customAgents'
import { boundsArg, placeSessionWindow, type Rect } from './windowPlacement'
import { createCloseGuard } from './closeGuard'
import { Background, startedAtLogin, type BackgroundSettings } from './background'
import iconIco from '../../build/icon.ico?asset'
import iconPng from '../../build/icons/256x256.png?asset'

let mainWindow: BrowserWindow | undefined
let store: Store | undefined
let sessions: SessionManager | undefined
/** MCP servers ask the user through it (SPEC → Questions and approvals → MCP servers asking through Gloss). */
const mcpAsk = new McpAskChannel((sessionId, ask, signal) => sessions ? sessions.askFromServer(sessionId, ask, signal) : Promise.resolve({ action: 'decline' }))
let settings: SettingsFile | undefined
/** The handlers a paired phone may call (SPEC → Remote and mobile). */
const phoneApi = new PhoneApi()
let phone: PhoneService | undefined
let quitting = false
let openCode: OpenCodeSupport
let openCodeRestartPending = false
let customAgentSupport: CustomAgentSupport
let credentials: Credentials
let accounts: Accounts
let currentProfile: CurrentProfile
let profilesService: ProfilesService
/** Agent processes (`runId`) whose account changed while they were busy: restarted when their turns end. */
const pendingRuns = new Set<string>()

/** Restarts the processes whose account changed, once they are idle (SPEC → Profiles: switching takes effect on the next turn). */
async function applyAccountChanges(): Promise<void> {
  for (const run of [...pendingRuns]) {
    if (!sessions || await sessions.restartIdleAgent(run, true)) pendingRuns.delete(run)
  }
}

/** The grey early builds gave Default, replaced by the default color at startup. */
const RETIRED_GRAY = '#8a867d'

/** The profiles in settings; Default alone until Gloss has written them. */
function profileList(): Profile[] {
  return settings?.state().global.profiles ?? initialProfiles({ upgraded: false, usedAgents: [], defaultAgent: 'claude', agentName: (id) => id })
}

/** The caller's profile id: the calling phone's own during a phone's call, else the desktop's. */
function currentProfileId(): string {
  return currentProfile.get(profileList(), callingPhone())?.id ?? DEFAULT_PROFILE_ID
}

/** A profile's own Chats vault in Documents (SPEC → Chats): `Chats`, or an earlier `Second Brain` folder. */
function ownVaultFolder(profileId: string | undefined): string {
  const docs = app.getPath('documents')
  return join(docs, ownVaultName(profileId, (name) => isFolder(join(docs, name)), DEFAULT_PROFILE_ID))
}

/**
 * The environment an agent process runs in: Gloss's own, with the variables of its profile's
 * active account for that agent (SPEC → Profiles). Throws when the agent isn't in the profile.
 */
function accountEnv(config: AgentConfig): NodeJS.ProcessEnv {
  const base = agentEnv(config)
  const profiles = settings?.state().global.profiles
  // Before Gloss wrote the profiles, agents run as they always did.
  if (!profiles) return base
  const id = config.profile ?? DEFAULT_PROFILE_ID
  const profile = profiles.find((p) => p.id === id)
  if (!profile) throw new Error(`The profile ${id} no longer exists. Its sessions can't run until a profile with that id is back in Settings > Profiles.`)
  const account = activeAccount(profile, config.id)
  if (!account) throw new Error(`${config.name} isn't set up in the ${profile.name} profile. Add it in Settings > Profiles.`)
  accounts.prepare(profile, config.id, account)
  return withAccountEnv(base, accounts.environment(profile, config.id, account, credentials.get(profile.id, account.id)))
}

/** The processes whose account a settings change switched or edited, by `runId`. */
function changedRuns(next: Profile[] | undefined, previous: Profile[] | undefined): string[] {
  const runs: string[] = []
  for (const profile of [...(next ?? []), ...(previous ?? [])]) {
    const before = previous?.find((p) => p.id === profile.id)
    const after = next?.find((p) => p.id === profile.id)
    for (const agent of new Set([...Object.keys(before?.agents ?? {}), ...Object.keys(after?.agents ?? {})])) {
      if (JSON.stringify(activeAccount(before, agent)) !== JSON.stringify(activeAccount(after, agent))) runs.push(runId(agent, profile.id))
    }
  }
  return [...new Set(runs)]
}
const appliedCustomAgents = new Map<string, CustomAgent>()
const pendingCustomAgents = new Set<string>()
let applyingCustomAgents = false
let pluginLibrary: PluginLibrary | undefined
const pluginRefresh = new PluginRefresh({
  // Before the session manager exists no agent is running, so there's nothing to restart.
  restartIdleAgent: (id) => sessions ? sessions.restartIdleAgent(id, true) : Promise.resolve(true),
  reconcile: () => pluginLibrary?.reconcile(),
  markPending: (ids) => pluginLibrary?.markPending(ids),
  refreshed: (id) => pluginLibrary?.refreshed(id),
  changed: () => emit({ type: 'pluginsChanged' })
})

async function applyCustomAgentChanges(): Promise<void> {
  if (applyingCustomAgents) return
  applyingCustomAgents = true
  try {
    for (const id of pendingCustomAgents) {
      if (!sessions || !await sessions.restartIdleAgent(id, true)) continue
      const agent = settings?.state().global.customAgents?.find((p) => p.id === id)
      if (agent) appliedCustomAgents.set(id, agent)
      else appliedCustomAgents.delete(id)
      pendingCustomAgents.delete(id)
    }
  } finally {
    applyingCustomAgents = false
  }
}
const agentClis = new AgentClis()
/** The configured path of an agent's CLI; empty finds an installed copy (SPEC → Shipping). */
function cliSetting(kind: CliKind): string {
  const global = settings?.state().global
  return (kind === 'claude' ? global?.claudeExecutable : kind === 'codex' ? global?.codexExecutable : global?.antigravityExecutable) ?? ''
}
/** Points an agent's launch at its installed CLI: an adapter gets the CLI's path, a CLI that is its own ACP server (Antigravity) is run. */
async function withCli(config: AgentConfig, env: NodeJS.ProcessEnv): Promise<{ config: AgentConfig; env: NodeJS.ProcessEnv }> {
  if (!config.cli) return { config, env }
  const cli = await agentClis.resolve(config.cli.kind, cliSetting(config.cli.kind))
  return config.cli.env ? { config, env: { ...env, [config.cli.env]: cli } } : { config: { ...config, command: cli }, env }
}
const usage = new UsageSource(
  async (cwd, env) => fetchClaudeUsage(cwd, await agentClis.resolve('claude', cliSetting('claude')), env),
  async (cwd, env) => fetchCodexUsage(cwd, await agentClis.resolve('codex', cliSetting('codex')), env)
)

/**
 * The usage popup's numbers for an agent process: its profile's active account's plan limits, or
 * "billed per token" for an API key or cloud account (SPEC → Profiles).
 */
async function usageFor(run: string, cwd: string): Promise<PlanUsage | null> {
  const { agent, profile: profileId } = parseRun(run)
  const profile = settings?.state().global.profiles?.find((p) => p.id === profileId)
  const account = profile ? activeAccount(profile, agent) : undefined
  if (profile && !account) return null
  if (account && account.kind !== 'subscription') {
    return { plan: null, available: false, limits: [], extraUsage: null, account: account.name, ...(account.kind === 'apiKey' || account.kind === 'cloud' ? { perToken: true as const } : {}) }
  }
  let env: Record<string, string> | undefined
  if (profile && account && !account.native) {
    accounts.prepare(profile, agent, account)
    const full = withAccountEnv(process.env, accounts.environment(profile, agent, account, credentials.get(profile.id, account.id)))
    env = Object.fromEntries(Object.entries(full).filter((e): e is [string, string] => typeof e[1] === 'string'))
  }
  const result = await usage.get(run, cwd, env)
  return result && account ? { ...result, account: account.name } : result
}

function isExternalUrl(url: string): boolean {
  try {
    const { protocol } = new URL(url)
    return protocol === 'https:' || protocol === 'http:' || protocol === 'mailto:'
  } catch {
    return false
  }
}

// The renderer draws the title bar (SPEC → Title bar); the system's window controls sit
// over its right end (the traffic lights over its left on macOS), in its colors.
const TITLE_BAR_HEIGHT = 40

/**
 * The window controls' colors: styles.css's --title-bar and --ink for the theme in use.
 * Their hover tint comes from Chromium's native theme, which follows the theme setting
 * (themeSource), so it contrasts with them.
 */
function titleBarOverlay(): Electron.TitleBarOverlayOptions {
  return nativeTheme.shouldUseDarkColors
    ? { color: '#0c0b0a', symbolColor: '#efeee9', height: TITLE_BAR_HEIGHT }
    : { color: '#ebeae4', symbolColor: '#1c1b18', height: TITLE_BAR_HEIGHT }
}

function updateTitleBar(): void {
  if (process.platform !== 'darwin') {
    for (const win of glossWindows()) if (!annotateWindows.has(win.webContents.id)) win.setTitleBarOverlay(titleBarOverlay())
  }
}

/** Session id → the window it is popped out into (SPEC → Session windows). */
const sessionWindows = new Map<string, BrowserWindow>()
/** Each session window's session and the state it opened with, by its webContents id. */
const windowStates = new Map<number, { sessionId: string; state: PaneState }>()
/** Annotation windows by webContents id: what each opened with, and how it answers the window that asked. */
const annotateWindows = new Map<number, { win: BrowserWindow; request: AnnotateRequest; finish(result: AnnotateResult): void }>()/** The Gloss window focused last (not an annotation window): its composer used last takes a capture. */
let lastFocused: BrowserWindow | undefined

/** The main window, the session windows and the annotation windows (not capture overlays). */
function glossWindows(): BrowserWindow[] {
  return [mainWindow, ...sessionWindows.values(), ...[...annotateWindows.values()].map((a) => a.win)]
    .filter((w): w is BrowserWindow => w !== undefined && !w.isDestroyed())
}

function isGlossSender(sender: WebContents): boolean {
  return glossWindows().some((w) => w.webContents === sender)
}

/** The session a session window holds, by its webContents. */
function windowSession(sender: WebContents): string | undefined {
  for (const [id, win] of sessionWindows) if (!win.isDestroyed() && win.webContents === sender) return id
  return undefined
}

/** The windows closing the main window hid, while Gloss runs in the tray. */
const trayHidden = new Set<BrowserWindow>()

let background: Background | undefined

function closesToTray(): boolean {
  return settings?.state().global.closeToTray !== false
}

/** Closing the main window with closeToTray on: every Gloss window hides, and sessions keep running. */
function hideToTray(): void {
  for (const win of glossWindows()) {
    if (!win.isVisible()) continue
    trayHidden.add(win)
    win.hide()
  }
}

/** Shows the windows hiding in the tray again, `except` one about to come forward. */
function leaveTray(except?: BrowserWindow): void {
  for (const win of trayHidden) if (win !== except && !win.isDestroyed()) win.showInactive()
  trayHidden.clear()
}

/** The tray icon, a second launch and the macOS dock: brings Gloss back. */
function showGloss(): void {
  if (!mainWindow || mainWindow.isDestroyed()) createWindow()
  else bringForward(mainWindow)
}

function bringForward(win: BrowserWindow): void {
  leaveTray(win)
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
}

/**
 * A Gloss window: the title bar, icon, security settings and navigation guards every one has.
 * A frameless one (the annotation window) has no title bar or window controls: the page has its
 * own buttons and is its drag area, and the system still resizes it by its edges.
 */
function newWindow(bounds: Partial<Rect> & { width: number; height: number }, frameless = false, hidden = false): BrowserWindow {
  const win = new BrowserWindow({
    title: 'Gloss',
    ...(frameless
      ? { frame: false, fullscreenable: false }
      : {
          titleBarStyle: 'hidden',
          // On macOS `true` only turns on the titlebar-area CSS variables the title bar lays out with.
          titleBarOverlay: process.platform === 'darwin' ? true : titleBarOverlay(),
          trafficLightPosition: { x: 14, y: 13 }
        }),
    // Windows takes every size from the .ico; macOS uses the app bundle's icon instead.
    icon: process.platform === 'win32' ? iconIco : iconPng,
    ...bounds,
    minWidth: 720,
    minHeight: 480,
    show: false,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })
  if (!hidden) win.once('ready-to-show', () => win.show())
  win.on('focus', () => {
    if (!annotateWindows.has(win.webContents.id)) lastFocused = win
  })
  // The renderer shows how to leave full screen; macOS shows its own controls.
  if (process.platform !== 'darwin') {
    win.on('enter-full-screen', () => win.webContents.send(IPC.event, { type: 'fullScreen' } satisfies GlossEvent))
  }
  win.webContents.on('before-input-event', (event, input) => {
    if (process.platform === 'darwin') {
      // The native menu must not revive the old fullscreen accelerator after a rebind.
      win.webContents.setIgnoreMenuShortcuts(capture.paused || (input.control && input.meta && input.key.toLowerCase() === 'f'))
    }
    if (handleShortcut(win, input)) event.preventDefault()
  })

  // Agent output is untrusted. Never open new windows or navigate away from the
  // app; send web links to the system browser instead.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isExternalUrl(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (event, url) => {
    if (url === win.webContents.getURL()) return
    event.preventDefault()
    if (isExternalUrl(url)) void shell.openExternal(url)
  })
  return win
}

/** The main window; `hidden` starts it in the tray (at sign-in). */
function createWindow(hidden = false): void {
  const win = newWindow({ width: 1280, height: 820 }, false, hidden)
  mainWindow = win
  if (hidden) trayHidden.add(win)
  win.on('close', (event) => {
    if (!quitting && closesToTray()) {
      event.preventDefault()
      hideToTray()
      return
    }
    guardClose(event, () => { if (!win.isDestroyed()) win.close() })
  })
  // Windows is shutting down or signing out: let the window close.
  win.on('session-end', () => { quitting = true })
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = undefined
    // Closing the main window (without the tray) quits Gloss, session windows included.
    for (const w of sessionWindows.values()) if (!w.isDestroyed()) w.close()
    for (const { win: w } of annotateWindows.values()) if (!w.isDestroyed()) w.close()
  })
  loadPage(win, 'index.html')
}

/**
 * Where the last window of a kind was, by its file in userData: session windows
 * (SPEC → Session windows → Restart) and annotation windows.
 */
type BoundsFile = 'session-window.json' | 'annotate-window.json'

function savedBounds(file: BoundsFile): Rect | null {
  try {
    return boundsArg(JSON.parse(readFileSync(join(app.getPath('userData'), file), 'utf8')))
  } catch {
    return null
  }
}

const boundsTimers = new Map<BoundsFile, ReturnType<typeof setTimeout>>()
function saveBounds(win: BrowserWindow, file: BoundsFile, now = false): void {
  if (win.isDestroyed() || win.isMinimized() || win.isFullScreen()) return
  const bounds = win.getNormalBounds()
  clearTimeout(boundsTimers.get(file))
  const write = (): void => void writeFile(join(app.getPath('userData'), file), JSON.stringify(bounds)).catch(() => {})
  if (now) write()
  else boundsTimers.set(file, setTimeout(write, 500))
}

/** Remembers where the user leaves the window. */
function trackBounds(win: BrowserWindow, file: BoundsFile): void {
  win.on('moved', () => saveBounds(win, file))
  win.on('resized', () => saveBounds(win, file))
  win.on('close', () => saveBounds(win, file, true))
}

/** Tells every window which sessions are popped out, and whose window is focused. */
function sendWindows(): void {
  const focused = [...sessionWindows].find(([, w]) => !w.isDestroyed() && w.isFocused())?.[0] ?? null
  emit({ type: 'windows', popped: [...sessionWindows.keys()], focused })
}

/** Pops a session out into its own window, where it opens with `state` (SPEC → Session windows). */
function openSessionWindow(sessionId: string, state: PaneState): void {
  const home = mainWindow && !mainWindow.isDestroyed()
    ? screen.getDisplayMatching(mainWindow.getBounds()).workArea
    : screen.getPrimaryDisplay().workArea
  const bounds = placeSessionWindow(
    savedBounds('session-window.json'),
    [...sessionWindows.values()].filter((w) => !w.isDestroyed()).map((w) => w.getBounds()),
    screen.getAllDisplays().map((d) => d.workArea),
    home
  )
  const win = newWindow(bounds)
  const contentsId = win.webContents.id
  sessionWindows.set(sessionId, win)
  windowStates.set(contentsId, { sessionId, state })
  win.on('focus', sendWindows)
  win.on('blur', sendWindows)
  trackBounds(win, 'session-window.json')
  win.on('closed', () => {
    windowStates.delete(contentsId)
    if (sessionWindows.get(sessionId) === win) sessionWindows.delete(sessionId)
    if (lastFocused === win) lastFocused = undefined
    sendWindows()
  })
  loadPage(win, 'index.html', { session: sessionId })
  sendWindows()
}

/**
 * Opens the annotation canvas in its own window (SPEC → Visual feedback → Annotation canvas),
 * where the user left the last one, else centered on the display of the window that asked.
 * Resolves with what was added, or null once it closes without; it closes with that window.
 */
function openAnnotateWindow(opener: BrowserWindow, request: AnnotateRequest): Promise<AnnotateResult> {
  return new Promise((resolve) => {
    const bounds = placeSessionWindow(
      savedBounds('annotate-window.json'),
      [...annotateWindows.values()].filter((a) => !a.win.isDestroyed()).map((a) => a.win.getBounds()),
      screen.getAllDisplays().map((d) => d.workArea),
      screen.getDisplayMatching(opener.getBounds()).workArea
    )
    const win = newWindow(bounds, true)
    const contentsId = win.webContents.id
    let done = false
    const finish = (result: AnnotateResult): void => {
      if (done) return
      done = true
      resolve(result)
      if (!win.isDestroyed()) win.close()
    }
    const closeWithOpener = (): void => {
      if (!win.isDestroyed()) win.close()
    }
    annotateWindows.set(contentsId, { win, request, finish })
    opener.once('closed', closeWithOpener)
    trackBounds(win, 'annotate-window.json')
    const sendMaximized = (): void => {
      win.webContents.send(IPC.event, { type: 'annotateMaximized', maximized: win.isMaximized() } satisfies GlossEvent)
    }
    win.on('maximize', sendMaximized)
    win.on('unmaximize', sendMaximized)
    win.on('closed', () => {
      annotateWindows.delete(contentsId)
      if (!opener.isDestroyed()) opener.removeListener('closed', closeWithOpener)
      finish(null)
    })
    loadPage(win, 'index.html', { annotate: '1' })
  })
}

function annotateRequestArg(value: unknown): AnnotateRequest {
  const r = (typeof value === 'object' && value !== null ? value : {}) as Partial<AnnotateRequest>
  const a = r.annotation
  const c = a?.capture
  if (!a || !c || typeof c.data !== 'string' || typeof c.width !== 'number' || typeof c.height !== 'number' ||
    !Array.isArray(a.shapes) || !Array.isArray(a.pins)) throw new Error('Invalid annotation')
  return { annotation: a, retake: r.retake === true }
}

function annotateResultArg(value: unknown): AnnotateResult {
  if (value === null) return null
  const r = (typeof value === 'object' ? value : {}) as Partial<NonNullable<AnnotateResult>>
  if (r.image?.kind !== 'image' || typeof r.image.data !== 'string' || !r.annotation) throw new Error('Invalid annotation result')
  return { image: r.image, annotation: r.annotation }
}

/** Loads one of the renderer's pages: from the dev server in development, else from the build. */
function loadPage(win: BrowserWindow, page: 'index.html' | 'capture.html', query?: Record<string, string>): void {
  const devUrl = process.env.ELECTRON_RENDERER_URL
  if (!app.isPackaged && devUrl) {
    const url = new URL(page, devUrl.endsWith('/') ? devUrl : `${devUrl}/`)
    for (const [k, v] of Object.entries(query ?? {})) url.searchParams.set(k, v)
    void win.loadURL(url.href)
  } else {
    void win.loadFile(join(__dirname, '../renderer', page), query ? { query } : undefined)
  }
}

/**
 * The default menu's shortcuts, kept on Windows and Linux where Gloss has no menu:
 * zoom always, and DevTools and reload in development.
 */
let shortcutBindings: Record<string, string> = {}

function handleShortcut(win: BrowserWindow, input: Electron.Input): boolean {
  // AltGr arrives as Ctrl+Alt on Windows; leave it to typing.
  if (input.type !== 'keyDown' || capture.paused) return false
  if (matchesBinding({ key: input.key, ctrlKey: input.control, metaKey: input.meta, altKey: input.alt, shiftKey: input.shift }, bindingFor('fullscreen', shortcutBindings, isMac(process.platform)), isMac(process.platform))) { win.setFullScreen(!win.isFullScreen()); return true }
  if (input.alt) return false
  const mod = process.platform === 'darwin' ? input.meta : input.control
  const key = input.key.toLowerCase()
  const contents = win.webContents
  if (mod && (key === '=' || key === '+')) contents.setZoomLevel(Math.min(contents.getZoomLevel() + 0.5, 5))
  else if (mod && key === '-') contents.setZoomLevel(Math.max(contents.getZoomLevel() - 0.5, -3))
  else if (mod && key === '0') contents.setZoomLevel(0)
  else if (!app.isPackaged && (key === 'f12' || (mod && input.shift && key === 'i'))) contents.toggleDevTools()
  else if (!app.isPackaged && mod && key === 'r') contents.reload()
  else return false
  return true
}

/** Sessions with a turn running, background jobs, or waiting for a usage-limit reset. */
const turning = new Set<string>()
const withJobs = new Set<string>()
const waitingContinue = new Set<string>()
const activeWorkingCount = (): number => new Set([...turning, ...withJobs]).size
const workingCount = (): number => new Set([...turning, ...withJobs, ...waitingContinue]).size
let awake: number | null = null
let continueAwake: number | null = null

let closeConfirmation: { requestId: string; sender: Electron.WebContents; finish(close: boolean): void } | undefined
/** What the close warning is for: restarting into an update words it as a restart. */
let closeAction: 'close' | 'restart' = 'close'
let updates: Updates | undefined

const guardClose = createCloseGuard({
  isWorking: () => workingCount() > 0,
  confirm: () => new Promise<boolean>((resolve) => {
    const parent = lastFocused && !lastFocused.isDestroyed() ? lastFocused : mainWindow
    if (!parent || parent.isDestroyed()) { resolve(false); return }
    const sender = parent.webContents
    const requestId = randomUUID()
    const dismiss = (): void => finish(false)
    const finish = (close: boolean): void => {
      sender.removeListener('destroyed', dismiss)
      sender.removeListener('render-process-gone', dismiss)
      sender.removeListener('did-start-navigation', dismiss)
      closeConfirmation = undefined
      resolve(close)
    }
    closeConfirmation = { requestId, sender, finish }
    sender.once('destroyed', dismiss)
    sender.once('render-process-gone', dismiss)
    sender.once('did-start-navigation', dismiss)
    parent.show()
    parent.focus()
    sender.send(IPC.event, { type: 'confirmClose', requestId, working: workingCount(), ...(closeAction === 'restart' && { action: 'restart' }) } satisfies GlossEvent)
  })
})

/** Keeps the computer from sleeping while an agent works or waits for a usage-limit reset. */
function keepAwake(event: GlossEvent): void {
  if (event.type === 'turnStart') turning.add(event.sessionId)
  else if (event.type === 'turnEnd') turning.delete(event.sessionId)
  else if (event.type === 'background' && event.threads.length > 0) withJobs.add(event.sessionId)
  else if (event.type === 'background') withJobs.delete(event.sessionId)
  else if (event.type === 'scheduledContinue') {
    if (event.scheduled) waitingContinue.add(event.sessionId)
    else waitingContinue.delete(event.sessionId)
  } else if (event.type === 'sessionDeleted') {
    turning.delete(event.sessionId)
    withJobs.delete(event.sessionId)
    waitingContinue.delete(event.sessionId)
  } else return
  if (activeWorkingCount() > 0 && awake === null) awake = powerSaveBlocker.start('prevent-display-sleep')
  else if (activeWorkingCount() === 0 && awake !== null) {
    powerSaveBlocker.stop(awake)
    awake = null
  }
  // Scheduled overnight waits only need system-awake so the display can still turn off.
  if (waitingContinue.size > 0 && continueAwake === null) continueAwake = powerSaveBlocker.start('prevent-app-suspension')
  else if (waitingContinue.size === 0 && continueAwake !== null) {
    powerSaveBlocker.stop(continueAwake)
    continueAwake = null
  }
}

function backgroundSettings(g: GlobalSettings): BackgroundSettings {
  return { closeToTray: g.closeToTray !== false, startAtLogin: g.startAtLogin === true, keepAwake: g.keepAwake === true }
}

function emit(event: GlossEvent): void {
  if (event.type === 'reveal') {
    // A notification's session opens where it is: its own window, else the main one.
    ;(sessionWindows.get(event.sessionId) ?? mainWindow)?.webContents.send(IPC.event, event)
  } else if (event.type === 'captureShortcut') {
    const win = lastFocused && !lastFocused.isDestroyed() ? lastFocused : mainWindow
    win?.webContents.send(IPC.event, event)
  } else {
    for (const win of glossWindows()) win.webContents.send(IPC.event, event)
  }
  phone?.broadcast(event)
  if (event.type === 'sessionDeleted') sessionWindows.get(event.sessionId)?.close()
  keepAwake(event)
  if (event.type === 'turnEnd') notifyTurnEnd(event)
  if (event.type === 'requests') notifyRequests(event)
  if (event.type === 'turnEnd' && openCodeRestartPending) {
    void sessions?.restartIdleAgent('opencode').then((restarted) => { if (restarted) openCodeRestartPending = false })
  }
  if (event.type === 'turnEnd' && pendingCustomAgents.size) void applyCustomAgentChanges()
  if (event.type === 'turnEnd' && pendingRuns.size) void applyAccountChanges()
  if (event.type === 'turnEnd') pluginRefresh.retry()
}

/** The capture shortcut (SPEC → Visual feedback): the setting, what is registered now, and why it isn't. */
const capture = { setting: '', registered: null as string | null, error: null as string | null, paused: false }

/**
 * Registers the setting's capture shortcut in place of the last one. It is the only one, and works
 * whether Gloss or another app is in front: the renderer starts a capture for the composer used
 * last. Empty turns it off. Another app holding the keys leaves none registered, without a note
 * (another Gloss holds them while testing). While the settings screen records a new one it is paused, or the
 * keys would start a capture instead of reaching it.
 */
function setCaptureShortcut(accelerator: string | undefined): void {
  if (capture.registered) globalShortcut.unregister(capture.registered)
  capture.registered = null
  capture.error = null
  capture.setting = (accelerator ?? '').trim()
  if (!capture.setting || capture.paused) return
  const keys = normalizeShortcut(capture.setting.replace(/Mod/g, process.platform === 'darwin' ? 'Super' : 'Ctrl'))
  if (!keys) {
    capture.error = `${capture.setting} isn't a key combination Gloss can use.`
    return
  }
  try {
    if (globalShortcut.register(keys, () => emit({ type: 'captureShortcut' }))) capture.registered = keys
  } catch {
    capture.error = `${capture.setting} isn't a key combination Gloss can use.`
  }
}

/** Shown notifications, kept so their click handlers survive garbage collection. */
const notifications = new Set<Notification>()

function formatNotifyReset(ms: number): string {
  const d = new Date(ms)
  const sameDay = d.toDateString() === new Date().toDateString()
  const time = d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
  return sameDay ? time : `${d.toLocaleDateString(undefined, { weekday: 'short' })} ${time}`
}

/** An OS notification when a turn ends or fails while Gloss isn't focused. Clicking it opens the session (and thread). */
function notifyTurnEnd(event: Extract<GlossEvent, { type: 'turnEnd' }>): void {
  // A queued message starting next, or a job still running, isn't the end of the agent's work.
  if (glossWindows().some((w) => w.isFocused()) || event.stopReason === 'cancelled' || event.continues || event.jobsRunning) return
  const shown = shownAs(event.sessionId, event.threadId)
  if (!shown) return
  const { session, threadId } = shown
  const scheduledLimit = event.recovery?.usageLimit?.scheduled ? event.recovery.usageLimit.resetsAt : undefined
  const body = scheduledLimit !== undefined
    ? `Usage limit reached · continuing at ${formatNotifyReset(scheduledLimit)}.`
    : event.error
      ? `The turn failed: ${event.error}`
      : threadId
        ? 'The agent replied in a thread.'
        : 'The agent finished.'
  phone?.notify({ title: session.title, body, sessionId: session.id, threadId })
  if (!Notification.isSupported()) return
  // Gloss plays its own chime (or none, if the user turned it off) instead of the system's sound.
  const n = new Notification({ title: session.title, body, silent: true })
  notifications.add(n)
  n.on('click', () => {
    notifications.delete(n)
    const win = sessionWindows.get(session.id) ?? mainWindow
    if (!win || win.isDestroyed()) return
    bringForward(win)
    emit({ type: 'reveal', sessionId: session.id, threadId })
  })
  n.on('close', () => notifications.delete(n))
  n.show()
}

/** The session and thread a session's turn or request is shown in: a fork thread's session in its parent (SPEC → Fork threads). */
function shownAs(sessionId: string, threadId: string | null): { session: Session; threadId: string | null } | null {
  const session = store?.getSession(sessionId)
  if (!session?.forkOf) return session ? { session, threadId } : null
  const parent = store?.getSession(session.forkOf.sessionId)
  return parent ? { session: parent, threadId: session.forkOf.threadId } : null
}

/** Per session, the open requests already notified about, so a changed list only notifies for new ones. */
const notifiedRequests = new Map<string, Set<string>>()

/** An OS notification when the agent starts waiting on the user while Gloss isn't focused (SPEC → Questions and approvals). */
function notifyRequests(event: Extract<GlossEvent, { type: 'requests' }>): void {
  const seen = notifiedRequests.get(event.sessionId)
  const fresh = event.requests.filter((r) => !seen?.has(r.id))
  notifiedRequests.set(event.sessionId, new Set(event.requests.map((r) => r.id)))
  const first = fresh[0]
  if (!first || glossWindows().some((w) => w.isFocused())) return
  const shown = shownAs(event.sessionId, first.threadId)
  if (!shown) return
  const { session, threadId } = shown
  const body = first.kind === 'question' ? `Waiting for you: ${first.message}` : `Waiting for your approval: ${first.title}`
  phone?.notify({ title: session.title, body, sessionId: session.id, threadId })
  if (!Notification.isSupported()) return
  const n = new Notification({ title: session.title, body, silent: true })
  notifications.add(n)
  n.on('click', () => {
    notifications.delete(n)
    const win = sessionWindows.get(session.id) ?? mainWindow
    if (!win || win.isDestroyed()) return
    bringForward(win)
    emit({ type: 'reveal', sessionId: session.id, threadId })
  })
  n.on('close', () => notifications.delete(n))
  n.show()
}

/**
 * Shows the renderer's badge: on Windows a dot over the taskbar icon, elsewhere the count
 * of unseen sessions where the OS has a badge (macOS, some Linux docks).
 */
function setBadge(value: unknown): void {
  if (typeof value !== 'object' || value === null) return
  const { state, unseen } = value as Partial<AppBadge>
  if (state !== null && state !== 'working' && state !== 'completed' && state !== 'failed') return
  if (process.platform !== 'win32') {
    app.setBadgeCount(typeof unseen === 'number' && unseen > 0 ? Math.floor(unseen) : 0)
    return
  }
  const win = mainWindow
  if (!win || win.isDestroyed()) return
  if (state === null) return win.setOverlayIcon(null, '')
  const icon = nativeImage.createFromBitmap(badgePixels(state), { width: BADGE_SIZE, height: BADGE_SIZE, scaleFactor: 2 })
  win.setOverlayIcon(icon, BADGE_LABEL[state])
}

function str(value: unknown, name: string): string {
  if (typeof value !== 'string') throw new Error(`Expected ${name} to be a string`)
  return value
}

function anchorArg(value: unknown): Anchor {
  const a = value as Partial<Record<string, unknown>> | null
  if (!a || typeof a.text !== 'string') throw new Error('Invalid anchor')
  if (a.kind === 'listItem' && Array.isArray(a.path) && a.path.every((n) => typeof n === 'number')) {
    return { kind: 'listItem', path: a.path as number[], text: a.text }
  }
  if (a.kind === 'selection' && typeof a.start === 'number' && typeof a.end === 'number') {
    return { kind: 'selection', start: a.start, end: a.end, text: a.text }
  }
  if (
    a.kind === 'line' &&
    typeof a.file === 'string' &&
    (a.side === 'old' || a.side === 'new') &&
    typeof a.start === 'number' &&
    typeof a.end === 'number' &&
    Array.isArray(a.lines) &&
    a.lines.every((l) => typeof l === 'string')
  ) {
    return { kind: 'line', file: a.file, side: a.side, start: a.start, end: a.end, text: a.text, lines: a.lines as string[] }
  }
  // The manager rebuilds a pin's anchor from its message; only which pin counts.
  if (a.kind === 'pin' && Number.isInteger(a.image) && Number.isInteger(a.pin)) {
    return { kind: 'pin', image: a.image as number, pin: a.pin as number, note: '', text: a.text }
  }
  throw new Error('Invalid anchor')
}

const MAX_ATTACHMENTS = 20
const MAX_IMAGE_BYTES = 10 * 1024 * 1024
const MAX_FILE_CHARS = 1024 * 1024

function attachmentsArg(value: unknown): Attachment[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > MAX_ATTACHMENTS) throw new Error('Invalid attachments')
  return value.map((v: unknown): Attachment => {
    const a = v as Partial<Record<string, unknown>> | null
    if (!a || typeof a.name !== 'string') throw new Error('Invalid attachment')
    if (
      a.kind === 'image' &&
      typeof a.mimeType === 'string' &&
      a.mimeType.startsWith('image/') &&
      typeof a.data === 'string' &&
      a.data.length <= (MAX_IMAGE_BYTES * 4) / 3 + 4
    ) {
      const pins = pinsArg(a.pins)
      return { kind: 'image', name: a.name, mimeType: a.mimeType, data: a.data, ...(pins ? { pins } : {}) }
    }
    if (a.kind === 'file' && typeof a.text === 'string') {
      if (a.text.length > MAX_FILE_CHARS) throw new Error(`${a.name} is too large to attach.`)
      return {
        kind: 'file',
        name: a.name,
        text: a.text,
        ...(typeof a.path === 'string' && a.path ? { path: a.path } : {}),
        ...(typeof a.mimeType === 'string' && a.mimeType ? { mimeType: a.mimeType } : {})
      }
    }
    throw new Error(`Invalid attachment ${a.name}`)
  })
}

const MAX_PINS = 99
const MAX_PIN_NOTE = 2000

/** An annotated screenshot's pins (SPEC → Visual feedback), or undefined for none. */
function pinsArg(value: unknown): Pin[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length > MAX_PINS) throw new Error('Invalid pins')
  const pins = value.map((v: unknown): Pin => {
    const p = v as Partial<Record<string, unknown>> | null
    if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y) || typeof p.note !== 'string' || p.note.length > MAX_PIN_NOTE) {
      throw new Error('Invalid pin')
    }
    return { x: p.x as number, y: p.y as number, note: p.note }
  })
  return pins.length > 0 ? pins : undefined
}

/** A folder path: an empty one would make the agent list every project's sessions. */
function folderArg(value: unknown, name: string): string {
  const path = str(value, name)
  if (path.trim() === '') throw new Error(`Expected ${name} to be a folder path`)
  return path
}

/** Checks an answer from the renderer; the manager checks it against the request. */
function answerArg(value: unknown): RequestAnswer {
  if (typeof value !== 'object' || value === null) throw new Error('Invalid answer')
  const a = value as Record<string, unknown>
  if (a.kind === 'permission') {
    if (a.cancelled === true) return { kind: 'permission', cancelled: true }
    return { kind: 'permission', optionId: str(a.optionId, 'optionId') }
  }
  if (a.kind === 'question') {
    if (a.action === 'decline' || a.action === 'cancel') return { kind: 'question', action: a.action }
    if (a.action === 'accept' && typeof a.content === 'object' && a.content !== null && !Array.isArray(a.content)) {
      const content: Record<string, AnswerValue> = {}
      for (const [k, v] of Object.entries(a.content)) {
        const ok = typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v)) ||
          (Array.isArray(v) && v.every((x) => typeof x === 'string'))
        if (!ok) throw new Error(`Invalid answer for ${k}`)
        content[k] = v as AnswerValue
      }
      return { kind: 'question', action: 'accept', content }
    }
  }
  throw new Error('Invalid answer')
}

function threadArg(value: unknown): string | null {
  return value === null ? null : str(value, 'threadId')
}

function exportLog(id: string, threadId: string | null): { title: string; markdown: string } {
  const s = store!
  const session = s.getSession(id)
  if (!session) throw new Error(`Unknown session ${id}`)
  const threads = s.listThreads(id)
  // A fork thread's log is in its own session (SPEC → Fork threads).
  const forks = threads.flatMap((t) => (t.fork ? [{ threadId: t.id, sessionId: t.fork.sessionId }] : []))
  const markdown = toMarkdown(
    {
      session,
      messages: [...s.listMessages(id), ...forks.flatMap((f) => s.listMessages(f.sessionId).filter((m) => m.threadId === f.threadId))],
      toolCalls: [...s.listToolCalls(id), ...forks.flatMap((f) => s.listToolCalls(f.sessionId).filter((t) => t.threadId === f.threadId))],
      threads
    },
    threadId
  )
  return { title: session.title, markdown }
}

function isFolder(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

async function pickFile(title: string, filter: Electron.FileFilter, defaultPath?: string): Promise<string | null> {
  const options: Electron.OpenDialogOptions = { title, defaultPath, filters: [filter], properties: ['openFile'] }
  const result = mainWindow ? await dialog.showOpenDialog(mainWindow, options) : await dialog.showOpenDialog(options)
  return result.canceled ? null : (result.filePaths[0] ?? null)
}

/** Where imported chime sounds live (SPEC → Notifications). */
function chimesDir(): string {
  return join(app.getPath('userData'), 'chimes')
}

/**
 * Before imports, Chime sound held a file's full path. Copies that file in and stores its
 * name instead; a path whose file is gone is cleared, so the built-in chime plays.
 */
async function importLegacyChime(settingsFile: SettingsFile): Promise<void> {
  const path = settingsFile.state().global.chimeSound?.trim()
  if (!path || !isAbsolute(path)) return
  const name = await importChime(chimesDir(), path).catch(() => '')
  try {
    settingsFile.update({ global: { chimeSound: name } })
  } catch {
    // settings.json isn't valid JSON right now; the legacy path just plays the built-in chime.
  }
}

async function pickFolder(title?: string, defaultPath?: string): Promise<string | null> {
  const options: Electron.OpenDialogOptions = { title, defaultPath, properties: ['openDirectory', 'createDirectory'] }
  const result = mainWindow ? await dialog.showOpenDialog(mainWindow, options) : await dialog.showOpenDialog(options)
  return result.canceled ? null : (result.filePaths[0] ?? null)
}

function registerIpc(manager: SessionManager, settingsFile: SettingsFile): void {
  // A window's call, and through the bridge a paired phone's (SPEC → Remote and mobile). `glossOnly`
  // refuses other webContents (the capture overlay, the annotation canvas).
  const share = (channel: string, handler: PhoneHandler, glossOnly?: string): void => {
    ipcMain.handle(channel, (e, ...args: unknown[]) => {
      if (glossOnly && !isGlossSender(e.sender)) throw new Error(glossOnly)
      return handler(...args)
    })
    phoneApi.add(channel, handler)
  }
  // The plugin library (SPEC → Plugins): desktop only, like the other settings. The library
  // checks each value's shape and limits itself.
  const library = pluginLibrary!
  ipcMain.handle(IPC.pluginsList, () => library.list())
  ipcMain.handle(IPC.pluginsReadFile, (_e, id: unknown, path: unknown) => library.readFile(str(id, 'plugin'), str(path, 'path')))
  ipcMain.handle(IPC.pluginsEnable, (_e, id: unknown, agentId: unknown, enabled: unknown) =>
    library.enable(str(id, 'plugin'), str(agentId, 'agent'), enabled as boolean))
  ipcMain.handle(IPC.pluginsSetSkillDirectory, (_e, agentId: unknown, directory: unknown) =>
    library.setSkillDirectory(str(agentId, 'agent'), str(directory, 'directory')))
  ipcMain.handle(IPC.pluginsRefresh, (_e, agentId: unknown) => {
    const id = str(agentId, 'agent')
    if (!listAgents().some(a => a.id === id) && !settingsFile.state().global.customAgents?.some(p => p.id === id)) throw new Error('Unknown agent.')
    library.reconcile()
    pluginRefresh.request([id])
  })
  ipcMain.handle(IPC.pluginsOpenInEditor, async (_e, id: unknown, path: unknown) => {
    const pluginId = str(id, 'plugin')
    // Apply the same path and text-file checks as the screen's preview.
    const file = library.readFile(pluginId, str(path, 'path'))
    const absolute = join(library.folder(pluginId), file.path)
    const args = editorArgs(settingsFile.state().global.externalEditor, absolute, 1)
    if (!args.length) throw new Error('Choose an external editor in Settings first.')
    await launchEditor(args, absolute)
  })
  ipcMain.handle(IPC.pluginsOpenFolder, async (_e, id: unknown) => {
    const error = await shell.openPath(id === undefined ? library.directory : library.folder(str(id, 'plugin')))
    if (error) throw new Error(error)
  })
  const agentEntries = (status?: OpenCodeStatus) => {
    const builtins = listAgents().map((agent) => {
      if (agent.id === 'opencode') return { ...agent, available: status?.available ?? false, setupMessage: status ? status.error ?? undefined : 'Checking OpenCode availability…' }
      if (agent.id !== 'claude' && agent.id !== 'codex' && agent.id !== 'antigravity') return agent
      // Available until a check says otherwise, so the default agent doesn't flicker at startup.
      const cli = agentClis.known(agent.id, cliSetting(agent.id))
      return cli && !cli.available ? { ...agent, available: false, setupMessage: cli.error ?? undefined } : agent
    })
    const customs = settingsFile.state().global.customAgents ?? []
    const missing = new Set(manager.listSessions().map((s) => s.agentId).filter((id) => id.startsWith('custom:') && !customs.some((p) => p.id === id)))
    const defaultId = settingsFile.state().global.defaultAgent
    if (defaultId.startsWith('custom:') && !customs.some((p) => p.id === defaultId)) missing.add(defaultId)
    const all = [...builtins, ...customs.map((p) => ({ id: p.id, name: p.name })), ...[...missing].map((id) => ({ id, name: id, available: false, setupMessage: 'Restore this custom agent with the same ID in Settings > Agents to resume its conversations.' }))]
    // An agent the window's profile doesn't have can't start sessions there (SPEC → Profiles).
    const current = settingsFile.state().global.profiles?.find((p) => p.id === currentProfileId())
    return current ? all.map((a) => current.agents[a.id] ? a : { ...a, available: false, outsideProfile: true as const, setupMessage: `Not set up in the ${current.name} profile. Add it in Settings > Profiles.` }) : all
  }
  const availability = new AgentAvailability((key) => openCode.check(key), (key, status) => {
    if (!quitting && (settingsFile.state().global.opencodeExecutable ?? '') === key) emit({ type: 'agents', agents: agentEntries(status) })
  })
  agentClis.changed = () => {
    if (!quitting) emit({ type: 'agents', agents: agentEntries(availability.get(settingsFile.state().global.opencodeExecutable ?? '')) })
  }
  share(IPC.agentsRateLimits, () => manager.rateLimits())
  share(IPC.agentsList, () => agentEntries(availability.get(settingsFile.state().global.opencodeExecutable ?? '')))
  ipcMain.handle(IPC.agentsTestCustom, (_e, agent: unknown) => {
    const error = customAgentError(agent)
    if (error) throw new Error(error)
    return customAgentSupport.check(agent as CustomAgent)
  })
  ipcMain.handle(IPC.agentsTestOpenCode, async (_e, executable: unknown) => {
    const key = str(executable, 'executable')
    const status = await openCode.check(key, true)
    availability.set(key, status)
    return status
  })
  share(IPC.projectsList, () => manager.listProjects())
  // Phones and other windows show it too.
  const added = (path: string): Project => {
    const project = manager.addProject(path)
    emit({ type: 'projects' })
    return project
  }
  ipcMain.handle(IPC.projectsOpen, async () => {
    const path = await pickFolder()
    if (!path) return null
    const existingProvider = projectSettings(settingsFile.state().projects, path).versionControl
    if (existingProvider) {
      if (existingProvider === 'perforce') await perforceWorkspace(path)
      return added(path)
    }
    const [git, p4] = await Promise.all([gitStatus(path), perforceWorkspace(path).catch((error: unknown) => error)])
    const available = !(p4 instanceof Error)
    if (!git && p4 instanceof Error && await hasPerforceConfig(path)) throw p4
    let provider: 'git' | 'perforce' = available ? 'perforce' : 'git'
    if (git && available) {
      const choice = await dialog.showMessageBox({ type: 'question', title: 'Version control', message: `Choose version control for ${path}`, buttons: ['Git', 'Perforce', 'Cancel'], defaultId: 2, cancelId: 2 })
      if (choice.response === 2) return null
      provider = choice.response === 1 ? 'perforce' : 'git'
    } else if (!git && p4 instanceof PerforceError && (p4.kind === 'login' || p4.kind === 'expired')) throw p4
    settingsFile.update({ project: { path, values: { versionControl: provider } } })
    return added(path)
  })
  ipcMain.handle(IPC.projectsAgentSessions, async (_e, path: unknown, agentId: unknown, signIn: unknown) => {
    const folder = folderArg(path, 'path')
    const id = str(agentId, 'agentId')
    // An agent that isn't installed (and isn't configured) has no sessions to list, not an error.
    if (id === 'claude' || id === 'codex' || id === 'antigravity') {
      const configured = cliSetting(id)
      const cli = await agentClis.check(id, configured)
      if (!cli.available && cli.executable === null && !configured.trim()) return []
    }
    return manager.agentSessions(folder, id, signIn === true)
  })
  ipcMain.handle(IPC.projectsDelete, (_e, path: unknown, options: unknown) => {
    const o = options && typeof options === 'object' ? options as { folder?: unknown; agents?: unknown } : {}
    const agents = Array.isArray(o.agents) ? o.agents.filter((a): a is string => typeof a === 'string') : []
    return manager.deleteProject(folderArg(path, 'path'), { folder: o.folder === true, agents })
  })
  const projectsHome = (): string => projectsFolder(settingsFile.state().global.projectsFolder)
  share(IPC.projectsGithubRepos, () => listRepos())
  ipcMain.handle(IPC.projectsClone, async (_e, repo: unknown) => {
    const name = str(repo, 'repo')
    const parent = await pickFolder(`Clone ${name} into`, projectsHome())
    return parent ? added(await cloneRepo(name, parent)) : null
  })
  // A phone can't pick a folder, so it clones and creates only in the projects folder.
  share(IPC.projectsCloneToProjectsFolder, async (repo: unknown) => added(await cloneRepo(str(repo, 'repo'), projectsHome())))
  share(IPC.projectsFolder, () => projectsHome())
  share(IPC.projectsCreate, async (name: unknown) => added(await createProject(projectsHome(), str(name, 'name'))))
  ipcMain.handle(IPC.projectsCreateAt, async () => {
    const dir = await pickFolder('New project', projectsHome())
    return dir ? added(await initProject(dir)) : null
  })
  registerComposerIpc(store!, isGlossSender, () => settingsFile.state().global.externalEditor, (sender) => {
    const win = glossWindows().find((w) => w.webContents === sender)
    if (!win) return
    bringForward(win)
    void takeForeground(win.getNativeWindowHandle())
  }, (cwd) => projectSettings(settingsFile.state().projects, cwd).versionControl === 'perforce')
  share(IPC.sessionsList, () => manager.listSessions())
  share(IPC.readMarkdownImage, (src: unknown, cwd: unknown) =>
    readMarkdownImage(str(src, 'src'), cwd === undefined ? undefined : folderArg(cwd, 'cwd'), settingsFile.state().global.remoteImages === true), 'Only a Gloss window can load images.')
  ipcMain.handle(IPC.openFileLink, async (_e, href: unknown) => {
    const link = fileLink(str(href, 'href'))
    if (!link || !isAbsolute(link.path)) throw new Error('Expected an absolute local file path.')
    if (!(await stat(link.path)).isFile()) throw new Error('This link does not point to a file.')
    if (isHtmlFile(link.path)) return shell.openExternal(pathToFileURL(link.path).href)
    if (isMediaFile(link.path)) {
      // Only media extensions reach openPath, so it never runs a linked program.
      const error = await shell.openPath(link.path)
      if (error) throw new Error(error)
      return
    }
    const args = editorArgs(settingsFile.state().global.externalEditor, link.path, link.line)
    if (args.length > 0) return launchEditor(args, link.path)
    // Other linked files stay in the editor or file manager.
    shell.showItemInFolder(link.path)
  })
  ipcMain.handle(IPC.search, (_e, request: SearchRequest) => store!.search(request))
  ipcMain.handle(IPC.confirmClose, (event, requestId: unknown, close: unknown) => {
    const pending = closeConfirmation
    if (!pending || event.sender !== pending.sender || requestId !== pending.requestId) return
    pending.finish(close === true)
  })
  ipcMain.handle(IPC.updatesState, () => updates!.state)
  ipcMain.handle(IPC.updatesCheck, () => updates!.check())
  ipcMain.handle(IPC.updatesRestart, () => {
    if (updates?.state.status !== 'ready') return
    // The installer starts before Gloss quits, so a running turn's warning comes first.
    closeAction = 'restart'
    const install = (): void => updates!.install()
    try {
      if (guardClose({ preventDefault() {} }, install)) install()
    } finally {
      closeAction = 'close'
    }
  })
  share(IPC.history, () => manager.messageHistory())
  registerCaptureIpc()
  ipcMain.handle(IPC.captureShortcutStatus, () => ({ shortcut: capture.registered, error: capture.error }))
  ipcMain.handle(IPC.capturePauseShortcut, (e, paused: unknown) => {
    if (e.sender !== mainWindow?.webContents) return
    capture.paused = paused === true
    setCaptureShortcut(capture.setting)
  })
  ipcMain.handle(IPC.annotateOpen, (e, request: unknown) => {
    const opener = glossWindows().find((w) => w.webContents === e.sender)
    if (!opener || annotateWindows.has(e.sender.id)) throw new Error('Only a Gloss window can open the annotation canvas.')
    return openAnnotateWindow(opener, annotateRequestArg(request))
  })
  ipcMain.handle(IPC.annotateInitial, (e) => annotateWindows.get(e.sender.id)?.request ?? null)
  ipcMain.handle(IPC.annotateFinish, (e, result: unknown) => {
    annotateWindows.get(e.sender.id)?.finish(annotateResultArg(result))
  })
  ipcMain.on(IPC.annotateMinimize, (e) => annotateWindows.get(e.sender.id)?.win.minimize())
  ipcMain.on(IPC.annotateToggleMaximize, (e) => {
    const win = annotateWindows.get(e.sender.id)?.win
    if (!win) return
    if (win.isMaximized()) win.unmaximize()
    else win.maximize()
  })
  ipcMain.handle(IPC.captureStart, async (e) => {
    const win = glossWindows().find((w) => w.webContents === e.sender)
    if (!win) throw new Error('Only a Gloss window can start a capture.')
    // Retake: the annotation window vanishes at once (made transparent first, as hide() alone
    // can fade out on Windows), is left out of the capture without waiting for the screen to
    // redraw, and, hidden, out of the windows the overlay offers.
    const retake = annotateWindows.has(e.sender.id)
    if (retake) {
      win.setOpacity(0)
      win.setContentProtection(true)
      win.hide()
    }
    try {
      return await startCapture({
        shortcuts: settingsFile.state().global.shortcuts,
        preload: join(__dirname, '../preload/capture.js'),
        load: (overlay) => loadPage(overlay, 'capture.html'),
        // Started from another app (the global shortcut), the canvas needs its window in front.
        // An overlay has the focus now, so Windows lets Gloss take it.
        onPicked: () => {
          if (!win.isDestroyed()) bringForward(win)
        }
      })
    } finally {
      // Back once something is picked, or the overlay is cancelled.
      if (retake && !win.isDestroyed()) {
        win.setContentProtection(false)
        win.setOpacity(1)
        bringForward(win)
      }
    }
  })
  /** New session's options (SPEC → Incognito chats): only `incognito`, a boolean. */
  const startOptions = (options: unknown): StartOptions => {
    if (options == null) return {}
    if (typeof options !== 'object') throw new Error('Expected options to be an object')
    const incognito = (options as { incognito?: unknown }).incognito
    if (incognito !== undefined && typeof incognito !== 'boolean') throw new Error('Expected incognito to be a boolean')
    return incognito ? { incognito } : {}
  }
  share(IPC.sessionsCreate, (cwd: unknown, agentId: unknown, options: unknown) =>
    manager.startSession(folderArg(cwd, 'cwd'), str(agentId, 'agentId'), undefined, startOptions(options))
  )
  share(IPC.sessionsCreateInWorktree, (project: unknown, agentId: unknown, options: unknown) =>
    manager.startWorktreeSession(folderArg(project, 'project'), str(agentId, 'agentId'), startOptions(options))
  )
  // An existing worktree is picked on the desktop's Worktrees screen; phones only start new ones.
  ipcMain.handle(IPC.sessionsCreateIn, (_e, project: unknown, path: unknown, agentId: unknown, options: unknown) =>
    manager.startSessionIn(folderArg(project, 'project'), folderArg(path, 'path'), str(agentId, 'agentId'), startOptions(options))
  )
  ipcMain.handle(IPC.worktreesList, (_e, project: unknown) => manager.listProjectWorktrees(folderArg(project, 'project')))
  ipcMain.handle(IPC.worktreesRemove, (_e, project: unknown, path: unknown) =>
    manager.removeProjectWorktree(folderArg(project, 'project'), folderArg(path, 'path'))
  )
  share(IPC.sessionsCreateReview, (cwd: unknown, agentId: unknown, baseRef: unknown, headRef: unknown, project: unknown) =>
    manager.createReview(
      folderArg(cwd, 'cwd'),
      str(agentId, 'agentId'),
      baseRef == null ? undefined : { baseRef: str(baseRef, 'baseRef'), ...(headRef == null ? {} : { headRef: str(headRef, 'headRef') }) },
      project == null ? undefined : folderArg(project, 'project')
    )
  )
  share(IPC.sessionsRunReview, (id: unknown) => manager.runReview(str(id, 'id')))
  share(IPC.sessionsReviewRefs, (id: unknown) => manager.reviewRefs(str(id, 'id')))
  ipcMain.handle(IPC.sessionsOpenReviewFile, async (_e, id: unknown, path: unknown, how: unknown, line: unknown) => {
    const file = await manager.reviewFilePath(str(id, 'id'), str(path, 'path'))
    if (how === 'reveal') return shell.showItemInFolder(file)
    const args = editorArgs(settingsFile.state().global.externalEditor, file, typeof line === 'number' && line > 0 ? Math.floor(line) : 1)
    if (args.length > 0) return launchEditor(args, file)
    const error = await shell.openPath(file)
    if (error) throw new Error(error)
  })
  share(IPC.sessionsSetReviewRange, (id: unknown, baseRef: unknown, headRef: unknown) =>
    manager.setReviewRange(str(id, 'id'), {
      baseRef: str(baseRef, 'baseRef'),
      ...(headRef == null ? {} : { headRef: str(headRef, 'headRef') })
    })
  )
  share(IPC.sessionsReviewDiff, (id: unknown) => manager.reviewDiff(str(id, 'id')))
  share(IPC.sessionsReviewFile, (id: unknown, path: unknown) =>
    manager.reviewFile(str(id, 'id'), str(path, 'path'))
  )
  ipcMain.handle(
    IPC.sessionsImport,
    (_e, cwd: unknown, agentId: unknown, acpSessionId: unknown, title: unknown, listedAt: unknown, project: unknown) =>
      manager.importSession(
        folderArg(cwd, 'cwd'),
        str(agentId, 'agentId'),
        str(acpSessionId, 'acpSessionId'),
        str(title, 'title'),
        typeof listedAt === 'string' ? listedAt : undefined,
        project == null ? undefined : folderArg(project, 'project')
      )
  )
  share(IPC.sessionsRewindPoints, (id: unknown) => manager.rewindPoints(str(id, 'id')), 'Only a Gloss window can rewind.')
  share(IPC.sessionsRewind, async (id: unknown, messageId: unknown) => {
    const sessionId = str(id, 'id')
    const targetId = str(messageId, 'messageId')
    const message = store!.listMessages(sessionId).find((m) => m.id === targetId && m.role === 'user')
    if (!message) throw new Error('That rewind point no longer exists.')
    await manager.rewindSession(sessionId, targetId)
    return { text: message.text, attachments: message.attachments ?? [] }
  }, 'Only a Gloss window can rewind.')
  // The phone gets the full view (its bridge defers images itself); windows get images as they show them.
  phoneApi.add(IPC.sessionsOpen, (id: unknown) => manager.openSession(str(id, 'id')))
  ipcMain.handle(IPC.sessionsOpen, (_e, id: unknown) => manager.openSession(str(id, 'id'), { images: false }))
  ipcMain.handle(IPC.sessionsImage, (_e, messageId: unknown, index: unknown) => manager.imageData(str(messageId, 'message'), Number(index)))
  share(IPC.sessionsRefresh, (id: unknown) => manager.refreshSession(str(id, 'id')))
  // The phone's long-press menu on a session row offers these too.
  share(IPC.sessionsRename, (id: unknown, title: unknown) => manager.renameSession(str(id, 'id'), str(title, 'title')))
  share(IPC.sessionsRestart, (id: unknown) => manager.restartSession(str(id, 'id')))
  share(IPC.sessionsDelete, (id: unknown) => manager.deleteSession(str(id, 'id')))
  share(IPC.sessionsMarkdown, (id: unknown, threadId: unknown) => exportLog(str(id, 'id'), threadArg(threadId)).markdown)
  share(IPC.sessionsSetChoice, (id: unknown, kind: unknown, value: unknown) => {
    if (kind !== 'model' && kind !== 'effort') throw new Error('kind must be "model" or "effort"')
    return manager.setChoice(str(id, 'id'), kind, str(value, 'value'))
  })
  share(IPC.sessionsSetMode, (id: unknown, modeId: unknown) => manager.setMode(str(id, 'id'), str(modeId, 'modeId')))
  share(IPC.sessionsSetAutoApprove, (id: unknown, on: unknown) => {
    if (typeof on !== 'boolean') throw new Error('Expected on to be a boolean')
    return manager.setAutoApprove(str(id, 'id'), on)
  })
  ipcMain.handle(IPC.sessionsSetIncognito, (_e, id: unknown, on: unknown) => {
    if (typeof on !== 'boolean') throw new Error('Expected on to be a boolean')
    return manager.setIncognito(str(id, 'id'), on)
  })
  share(IPC.requestsAnswer, (sessionId: unknown, requestId: unknown, answer: unknown) =>
    manager.answerRequest(str(sessionId, 'sessionId'), str(requestId, 'requestId'), answerArg(answer))
  )
  ipcMain.handle(IPC.sessionsCopyMarkdown, (_e, id: unknown, threadId: unknown) => {
    clipboard.writeText(exportLog(str(id, 'id'), threadArg(threadId)).markdown)
  })
  ipcMain.handle(IPC.sessionsSaveMarkdown, async (e, id: unknown, threadId: unknown) => {
    const { title, markdown } = exportLog(str(id, 'id'), threadArg(threadId))
    const options: Electron.SaveDialogOptions = {
      defaultPath: `${title.replace(/[\\/:*?"<>|]+/g, ' ').trim() || 'session'}.md`,
      filters: [{ name: 'Markdown', extensions: ['md'] }]
    }
    // Over the window that asked.
    const parent = glossWindows().find((w) => w.webContents === e.sender)
    const result = parent ? await dialog.showSaveDialog(parent, options) : await dialog.showSaveDialog(options)
    if (result.canceled || !result.filePath) return false
    await writeFile(result.filePath, markdown)
    return true
  })
  // Takes the session, not a path: shell.openPath would run a file it was given.
  ipcMain.handle(IPC.sessionsOpenFolder, async (_e, id: unknown) => {
    const session = store!.getSession(str(id, 'id'))
    if (!session) throw new Error(`Unknown session ${String(id)}`)
    const error = await shell.openPath(session.cwd)
    return error === '' ? null : error
  })
  ipcMain.handle(IPC.sessionsOpenObsidian, async (_e, id: unknown) => {
    const session = store!.getSession(str(id, 'id'))
    if (!session) throw new Error(`Unknown session ${String(id)}`)
    const vault = projectSettings(settingsFile.state().projects, session.project ?? session.cwd).obsidianVault
    if (!vault?.trim()) throw new Error('Set an Obsidian vault in project settings first.')
    await shell.openExternal(obsidianUri(vault))
  })
  share(IPC.sessionsPlanUsage, (id: unknown) => {
    const session = store!.getSession(str(id, 'id'))
    if (!session) throw new Error(`Unknown session ${String(id)}`)
    return usageFor(runId(session.agentId, session.profile ?? DEFAULT_PROFILE_ID), session.cwd)
  })
  ipcMain.handle(IPC.gitStatus, async (_e, cwd: unknown, sessionId: unknown) => {
    const path = str(cwd, 'cwd')
    const session = typeof sessionId === 'string' ? store!.getSession(sessionId) : undefined
    const isPerforce = session?.review ? !!perforceRange(session.review.baseRef) : projectSettings(settingsFile.state().projects, session?.project ?? path).versionControl === 'perforce'
    if (!isPerforce) return gitStatus(path)
    const status = await perforceStatus(path)
    if (typeof sessionId === 'string' && store!.getSession(sessionId)?.cwd === path) status.notOpened = await manager.notOpened(sessionId)
    return status
  })
  ipcMain.handle(IPC.gitPullRequest, (_e, cwd: unknown) => projectSettings(settingsFile.state().projects, str(cwd, 'cwd')).versionControl === 'perforce' ? null : pullRequest(str(cwd, 'cwd')))
  share(IPC.threadsCreate, (sessionId: unknown, anchorMessageId: unknown, anchor: unknown) =>
    manager.createThread(
      str(sessionId, 'sessionId'),
      anchorMessageId === null ? null : str(anchorMessageId, 'anchorMessageId'),
      anchorArg(anchor)
    )
  )
  share(IPC.threadsFork, (sessionId: unknown, anchorMessageId: unknown, anchor: unknown) =>
    manager.createForkThread(
      str(sessionId, 'sessionId'),
      anchorMessageId === null ? null : str(anchorMessageId, 'anchorMessageId'),
      anchorArg(anchor)
    )
  )
  share(IPC.threadsOpenFork, (forkSessionId: unknown) => manager.openFork(str(forkSessionId, 'forkSessionId')))
  share(IPC.threadsResolve, (sessionId: unknown, threadId: unknown, resolved: unknown) => {
    if (typeof resolved !== 'boolean') throw new Error('Expected resolved to be a boolean')
    return manager.resolveThread(str(sessionId, 'sessionId'), str(threadId, 'threadId'), resolved)
  })
  share(
    IPC.send,
    (sessionId: unknown, text: unknown, threadId: unknown, attachments: unknown, fromThread: unknown) =>
      manager.send(
        str(sessionId, 'sessionId'),
        str(text, 'text'),
        threadArg(threadId),
        attachmentsArg(attachments),
        threadArg(fromThread)
      )
  )
  share(IPC.steer, (sessionId: unknown, text: unknown, threadId: unknown, attachments: unknown) =>
    manager.steer(str(sessionId, 'sessionId'), str(text, 'text'), threadArg(threadId), attachmentsArg(attachments))
  )
  // The main window's renderer owns the badge (SPEC → Session windows).
  ipcMain.on(IPC.setBadge, (e, badge: unknown) => {
    if (e.sender === mainWindow?.webContents) setBadge(badge)
  })
  registerWindowsIpc()
  share(IPC.retry, (sessionId: unknown, messageId: unknown) => manager.retry(str(sessionId, 'sessionId'), str(messageId, 'messageId')))
  share(IPC.continueSchedule, (sessionId: unknown, threadId: unknown, resumeAt: unknown) => {
    if (typeof resumeAt !== 'number' || !Number.isFinite(resumeAt)) throw new Error('resumeAt must be a timestamp')
    manager.scheduleContinue(str(sessionId, 'sessionId'), threadArg(threadId), resumeAt)
  })
  share(IPC.continueCancel, (sessionId: unknown) => manager.cancelScheduledContinue(str(sessionId, 'sessionId')))
  share(IPC.cancel, (sessionId: unknown) => manager.cancel(str(sessionId, 'sessionId')))
  share(IPC.stopSubagent, (sessionId: unknown, launchId: unknown) => manager.stopSubagent(str(sessionId, 'sessionId'), str(launchId, 'launchId')))
  share(IPC.queueEdit, (sessionId: unknown, id: unknown, text: unknown) =>
    manager.editQueued(str(sessionId, 'sessionId'), str(id, 'id'), str(text, 'text'))
  )
  share(IPC.queueRemove, (sessionId: unknown, id: unknown) =>
    manager.removeQueued(str(sessionId, 'sessionId'), str(id, 'id'))
  )
  share(IPC.queueResume, (sessionId: unknown) => manager.resumeQueue(str(sessionId, 'sessionId')))
  ipcMain.handle(IPC.authSignIn, (_e, agentId: unknown, methodId: unknown) =>
    manager.signIn(str(agentId, 'agentId'), str(methodId, 'methodId'))
  )
  ipcMain.handle(IPC.authDismiss, (_e, agentId: unknown) =>
    manager.dismissSignIn(str(agentId, 'agentId'))
  )

  // Profiles (SPEC → Profiles). A phone switches its own profile and an agent's account; the rest,
  // secrets above all, is desktop only.
  const profiles = profilesService
  share(IPC.profilesState, () => profiles.state(callingPhone()))
  share(IPC.profilesSwitch, (id: unknown) => profiles.switchTo(str(id, 'id'), callingPhone()))
  share(IPC.profilesSetActive, (profileId: unknown, agent: unknown, accountId: unknown) =>
    profiles.setActive(str(profileId, 'profileId'), str(agent, 'agent'), str(accountId, 'accountId')))
  const desktop = (channel: string, fn: (...args: unknown[]) => unknown) =>
    ipcMain.handle(channel, (e, ...args: unknown[]) => {
      if (!isGlossSender(e.sender)) throw new Error('Only a Gloss window can change profiles.')
      return fn(...args)
    })
  desktop(IPC.profilesCreate, (name, color) => profiles.create(str(name, 'name'), str(color, 'color')))
  desktop(IPC.profilesRename, (id, name) => profiles.rename(str(id, 'id'), str(name, 'name')))
  desktop(IPC.profilesRecolor, (id, color) => profiles.recolor(str(id, 'id'), str(color, 'color')))
  desktop(IPC.profilesDelete, (id) => profiles.delete(str(id, 'id')))
  desktop(IPC.profilesNewAccountId, (profileId, name) => profiles.newAccountId(str(profileId, 'profileId'), str(name, 'name')))
  desktop(IPC.profilesSecrets, (profileId, accountId) => profiles.secrets(str(profileId, 'profileId'), str(accountId, 'accountId')))
  desktop(IPC.profilesSaveAccount, (profileId, agent, draft) => profiles.saveAccount(str(profileId, 'profileId'), str(agent, 'agent'), parseDraft(draft)))
  desktop(IPC.profilesRemoveAccount, (profileId, agent, accountId) =>
    profiles.removeAccount(str(profileId, 'profileId'), str(agent, 'agent'), str(accountId, 'accountId')))
  desktop(IPC.profilesSignOut, (profileId, agent, accountId) =>
    profiles.signOut(str(profileId, 'profileId'), str(agent, 'agent'), str(accountId, 'accountId')))
  desktop(IPC.profilesAccountStatus, (profileId, agent, accountId) =>
    profiles.accountStatus(str(profileId, 'profileId'), str(agent, 'agent'), str(accountId, 'accountId')))
  desktop(IPC.profilesSignIn, async (profileIdArg, agentArg, accountIdArg) => {
    const profileId = str(profileIdArg, 'profileId')
    const agent = str(agentArg, 'agent')
    const accountId = str(accountIdArg, 'accountId')
    if (agent !== 'claude' && agent !== 'codex') throw new Error('Only Claude and Codex accounts sign in from Gloss.')
    const base = getAgentConfig(agent)
    const env = { ...agentEnv(base), ...profiles.loginEnv(profileId, agent, accountId) }
    // A key or provider in Gloss's environment would sign the account in as something else.
    for (const name of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'OPENAI_API_KEY', 'CODEX_API_KEY']) delete env[name]
    let code: number | null
    if (agent === 'claude') {
      // The adapter's own subscription sign-in (its terminal auth method), run against the installed CLI.
      const launch = await withCli(base, env)
      code = await runInTerminal(launch.config.command, [...launch.config.args, '--cli', 'auth', 'login', '--claudeai'], launch.env)
    } else {
      code = await runInTerminal(await agentClis.resolve('codex', cliSetting('codex')), ['login'], env)
    }
    const status = profiles.accountStatus(profileId, agent, accountId)
    if (code !== 0 && !status.signedIn) throw new Error(`Sign-in did not finish (exit code ${code ?? 'unknown'}).`)
    // Its processes may have cached the signed-out state.
    void sessions?.restartIdleAgent(runId(agent, profileId), true)
    profiles.writeStatus()
    emit({ type: 'profiles', state: profiles.state() })
    return status
  })

  // Settings → Phone, from a Gloss window only (SPEC → Remote and mobile).
  const phoneCall = (channel: string, fn: (...args: unknown[]) => unknown) =>
    ipcMain.handle(channel, async (e, ...args: unknown[]) => {
      if (!isGlossSender(e.sender)) throw new Error('Only a Gloss window can manage phones.')
      if (!phone) throw new Error('Gloss is still starting.')
      await fn(...args)
      return phone.status()
    })
  phoneCall(IPC.phoneStatus, () => {})
  phoneCall(IPC.phoneRetry, () => phone?.retry())
  phoneCall(IPC.phonePair, () => phone?.pair())
  phoneCall(IPC.phoneCancelPairing, () => phone?.cancelPairing())
  phoneCall(IPC.phoneRemoveDevice, (id) => phone?.removeDevice(str(id, 'id')))

  ipcMain.handle(IPC.settingsGet, () => settingsFile.state())
  ipcMain.handle(IPC.settingsPreviewMcpImport, (_e, source: unknown) => {
    if (source !== 'gloss') throw new Error('Unknown MCP import source')
    return previewMcpImport(source, { legacy: settingsFile.state().projects })
  })
  ipcMain.handle(IPC.settingsUpdate, (_e, patch: unknown) => settingsFile.update(patchArg(patch)))
  ipcMain.handle(IPC.settingsOpenFile, async () => {
    const error = await shell.openPath(settingsFile.path)
    return error === '' ? null : error
  })
  ipcMain.handle(IPC.settingsPickFolder, async (_e, key: unknown) => {
    const field = SETTING_FIELDS.find((f) => f.scope === 'global' && f.folder && f.key === key)
    if (!field) throw new Error('Not a folder setting.')
    const global = settingsFile.state().global as unknown as Record<string, unknown>
    const profile = profileList().find((p) => p.id === currentProfileId())
    // Chats' vault is the window's profile's (SPEC → Profiles).
    const ownVault = field.key === 'secondBrain' && profile && (profile.id !== DEFAULT_PROFILE_ID || profile.secondBrain !== undefined)
    const current = ownVault ? profileSecondBrain(profile, undefined).trim()
      : typeof global[field.key] === 'string' ? (global[field.key] as string).trim() : ''
    const start = current && isFolder(current) ? current
      : field.key === 'projectsFolder' ? projectsFolder(undefined)
      : field.key === 'secondBrain' && isFolder(ownVaultFolder(profile?.id)) ? ownVaultFolder(profile?.id)
      : app.getPath('documents')
    const dir = await pickFolder(field.label, start)
    if (dir && ownVault && profile) return settingsFile.update({ global: { profiles: profileList().map((p) => (p.id === profile.id ? { ...p, secondBrain: dir } : p)) } })
    return dir ? settingsFile.update({ global: { [field.key]: dir } }) : null
  })
  ipcMain.handle(IPC.settingsChimes, () => listChimes(chimesDir()))
  // Copies the chosen file in and selects it, so the chime doesn't depend on the original staying put.
  ipcMain.handle(IPC.settingsImportChime, async () => {
    const file = await pickFile('Import a chime sound', { name: 'Audio', extensions: [...AUDIO_EXTENSIONS] }, app.getPath('music'))
    if (!file) return null
    const name = await importChime(chimesDir(), file)
    return settingsFile.update({ global: { chimeSound: name } })
  })
  ipcMain.handle(IPC.settingsOpenChimes, async () => {
    await mkdir(chimesDir(), { recursive: true })
    const error = await shell.openPath(chimesDir())
    return error === '' ? null : error
  })
  // Read here, not by URL, so the renderer's content security policy needn't allow local files.
  ipcMain.handle(IPC.settingsChimeSound, () => readChime(chimesDir(), settingsFile.state().global.chimeSound))
}

/** What a session's view showed, sent along when it moves to another window. */
function paneStateArg(value: unknown, sessionId: string): PaneState {
  const v = (typeof value === 'object' && value !== null ? value : {}) as Partial<Record<string, unknown>>
  const drafts: PaneState['drafts'] = {}
  if (typeof v.drafts === 'object' && v.drafts !== null) {
    for (const [key, draft] of Object.entries(v.drafts as Record<string, unknown>)) {
      // A session's drafts only: their keys start with its id.
      if (!key.startsWith(sessionId)) continue
      const d = draft as Partial<Record<string, unknown>> | null
      if (!d || typeof d.text !== 'string' || d.text.length > MAX_FILE_CHARS) continue
      drafts[key] = { text: d.text, attachments: attachmentsArg(d.attachments ?? []) }
    }
  }
  const scroll: PaneState['scroll'] = {}
  if (typeof v.scroll === 'object' && v.scroll !== null) {
    for (const [key, spot] of Object.entries(v.scroll as Record<string, unknown>)) {
      const p = spot as Partial<Record<string, unknown>> | null
      if (!key.startsWith(sessionId) || !p) continue
      if (p.bottom === true) scroll[key] = { bottom: true }
      else if (typeof p.id === 'string' && typeof p.offset === 'number' && Number.isFinite(p.offset)) {
        scroll[key] = { id: p.id, ...(typeof p.block === 'string' ? { block: p.block } : {}), offset: p.offset }
      }
    }
  }
  return {
    threadId: typeof v.threadId === 'string' ? v.threadId : null,
    sideOpen: v.sideOpen === true,
    general: v.general === true,
    sideTab: v.sideTab === 'queue' || v.sideTab === 'subagents' ? v.sideTab : 'threads',
    expandedFiles: Array.isArray(v.expandedFiles) ? v.expandedFiles.filter((f): f is string => typeof f === 'string') : [],
    drafts,
    scroll
  }
}

function mainActionArg(value: unknown): MainAction {
  const a = (typeof value === 'object' && value !== null ? value : {}) as Partial<Record<string, unknown>>
  if (a.kind === 'search' || a.kind === 'newSession' || a.kind === 'review' || a.kind === 'settings') return { kind: a.kind }
  if (a.kind === 'reviewFolder') return { kind: 'reviewFolder', sessionId: str(a.sessionId, 'sessionId'), ...(a.path == null ? {} : { path: folderArg(a.path, 'path') }) }
  if (a.kind === 'cycleSession') return { kind: 'cycleSession', back: a.back === true }
  if (a.kind === 'newReview') return { kind: 'newReview', sessionId: str(a.sessionId, 'sessionId') }
  throw new Error('Unknown action')
}

/** Session windows (SPEC → Session windows). */
function registerWindowsIpc(): void {
  ipcMain.handle(IPC.windowsPopOut, (e, id: unknown, state: unknown) => {
    if (e.sender !== mainWindow?.webContents) throw new Error('Only the main window can pop out a session.')
    const sessionId = str(id, 'sessionId')
    if (!store?.getSession(sessionId)) throw new Error('Session no longer exists.')
    const open = sessionWindows.get(sessionId)
    if (open && !open.isDestroyed()) return bringForward(open)
    openSessionWindow(sessionId, paneStateArg(state, sessionId))
  })
  ipcMain.handle(IPC.windowsPopIn, (e, state: unknown) => {
    const sessionId = windowSession(e.sender)
    const win = sessionId ? sessionWindows.get(sessionId) : undefined
    const main = mainWindow
    if (!sessionId || !win || !main || main.isDestroyed()) throw new Error('Only a session window can return to the main window.')
    const pane = paneStateArg(state, sessionId)
    // Listed as back in the main window before it opens the session there.
    sessionWindows.delete(sessionId)
    sendWindows()
    main.webContents.send(IPC.event, { type: 'popIn', sessionId, state: pane } satisfies GlossEvent)
    win.close()
    bringForward(main)
  })
  ipcMain.handle(IPC.windowsFocus, (_e, id: unknown) => {
    const win = sessionWindows.get(str(id, 'sessionId'))
    if (!win || win.isDestroyed()) return false
    bringForward(win)
    return true
  })
  ipcMain.handle(IPC.windowsList, () => ({
    popped: [...sessionWindows.keys()],
    focused: [...sessionWindows].find(([, w]) => !w.isDestroyed() && w.isFocused())?.[0] ?? null
  }))
  ipcMain.handle(IPC.windowsInitial, (e) => windowStates.get(e.sender.id) ?? null)
  ipcMain.on(IPC.windowsToMain, (e, action: unknown) => {
    const main = mainWindow
    if (!windowSession(e.sender) || !main || main.isDestroyed()) return
    let parsed: MainAction
    try {
      parsed = mainActionArg(action)
    } catch {
      return
    }
    bringForward(main)
    main.webContents.send(IPC.event, { type: 'mainAction', action: parsed } satisfies GlossEvent)
  })
}

// One Gloss per data folder: a second launch (the Start menu while Gloss sits in the tray)
// brings the running one forward. Development copies skip it, to run beside an installed one.
const primary = !app.isPackaged || app.requestSingleInstanceLock()
if (!primary) app.quit()
app.on('second-instance', () => { if (app.isReady()) showGloss() })

// Windows shows notifications only for an app with an AppUserModelID.
if (process.platform === 'win32') app.setAppUserModelId(app.isPackaged ? 'app.gloss' : process.execPath)

app.whenReady().then(async () => {
  if (!primary) return
  // Before any session starts, so every session's MCP servers can reach it.
  await mcpAsk.start().catch((err: unknown) => console.error('[gloss] the MCP ask channel did not start', err))
  // No File/Edit/View/Window menu bar on Windows and Linux. macOS keeps its menu
  // (it lives in the system menu bar, and copy and paste need its Edit menu).
  if (process.platform !== 'darwin') Menu.setApplicationMenu(null)
  const dataDir = app.getPath('userData')
  openCode = new OpenCodeSupport(dataDir)
  customAgentSupport = new CustomAgentSupport(dataDir)
  credentials = new Credentials(dataDir)
  accounts = new Accounts({ dataDir })
  currentProfile = new CurrentProfile(dataDir)
  store = new Store(join(dataDir, 'gloss.db'))
  const settingsFile = new SettingsFile({
    dir: dataDir,
    defaults: { defaultAgent: 'claude', theme: 'system', sessionOrder: 'created', turnEndSound: true, permissionMode: 'bypass', externalEditor: DEFAULT_EXTERNAL_EDITOR, mcpServers: [], captureShortcut: DEFAULT_CAPTURE_SHORTCUT, reviewWindow: true, phoneAccess: false, phonePort: 8443, closeToTray: true, startAtLogin: false, keepAwake: false, autoContinueAtUsageLimit: false },
    takeSecrets: (raw) => takeSecrets(raw, credentials),
    onChange(next, previous) {
      emit({ type: 'settings', state: next })
      for (const run of changedRuns(next.global.profiles, previous.global.profiles)) {
        pendingRuns.add(run)
        usage.forget(run)
      }
      for (const profile of next.global.profiles ?? []) {
        const before = previous.global.profiles?.find((p) => p.id === profile.id)
        if (!before) continue
        for (const agent of Object.keys(profile.agents)) {
          const now = activeAccount(profile, agent)
          if (now && before.agents[agent] && before.agents[agent].active !== now.id) sessions?.noteAccountSwitch(runId(agent, profile.id), now.name)
        }
      }
      if (pendingRuns.size) void applyAccountChanges()
      // An agent may edit the profiles in settings.json itself (SPEC → Profiles → Agent setup).
      if (profilesService && JSON.stringify(next.global.profiles) !== JSON.stringify(previous.global.profiles)) {
        // A profile's plugins changed: its agents restart between turns to pick them up.
        for (const profile of next.global.profiles ?? []) {
          const before = previous.global.profiles?.find((p) => p.id === profile.id)
          if (before && JSON.stringify(profilePlugins(before)) !== JSON.stringify(profilePlugins(profile))) {
            for (const agent of Object.keys(profile.agents)) pendingRuns.add(runId(agent, profile.id))
          }
        }
        if (pendingRuns.size) void applyAccountChanges()
        pluginLibrary?.settingsChanged()
        profilesService.writeStatus()
        emit({ type: 'profiles', state: profilesService.state() })
        emit({ type: 'projects' })
        agentClis.changed?.('claude')
      }
      // Fires nativeTheme's 'updated', which recolors the window controls.
      if (next.global.theme !== previous.global.theme) nativeTheme.themeSource = next.global.theme
      shortcutBindings = next.global.shortcuts ?? {}
      updateCaptureBindings(shortcutBindings)
      if (next.global.captureShortcut !== previous.global.captureShortcut) setCaptureShortcut(next.global.captureShortcut)
      if ((next.global.secondBrain ?? '') !== (previous.global.secondBrain ?? '')) emit({ type: 'projects' })
      void phone?.apply(next.global.phoneAccess ?? false, next.global.phonePort ?? 8443)
      background?.apply(backgroundSettings(next.global))
      for (const kind of ['claude', 'codex', 'antigravity'] as const) {
        const before = kind === 'claude' ? previous.global.claudeExecutable : kind === 'codex' ? previous.global.codexExecutable : previous.global.antigravityExecutable
        if (cliSetting(kind) === (before ?? '')) continue
        void sessions?.restartIdleAgent(kind)
        void agentClis.check(kind, cliSetting(kind), true)
      }
      if (next.global.autoUpdate !== previous.global.autoUpdate) updates?.setAutomatic(next.global.autoUpdate !== false)
      if (next.global.opencodeExecutable !== previous.global.opencodeExecutable) {
        openCodeRestartPending = true
        void sessions?.restartIdleAgent('opencode').then((restarted) => { if (restarted) openCodeRestartPending = false })
      }
      for (const p of [...(next.global.customAgents ?? []), ...(previous.global.customAgents ?? [])]) {
        const nextAgent = next.global.customAgents?.find((entry) => entry.id === p.id)
        if (JSON.stringify(nextAgent) !== JSON.stringify(appliedCustomAgents.get(p.id))) pendingCustomAgents.add(p.id)
      }
      void applyCustomAgentChanges()
      if (JSON.stringify(next.global.mcpServers) !== JSON.stringify(previous.global.mcpServers) || JSON.stringify(next.global.customAgents) !== JSON.stringify(previous.global.customAgents)) pluginLibrary?.settingsChanged()
    }
  })
  settings = settingsFile
  settingsFile.load()
  profilesService = new ProfilesService({
    dataDir,
    settings: settingsFile,
    credentials,
    accounts,
    current: currentProfile,
    env: process.env,
    forgetProfile: (id) => sessions?.forgetProfile(id),
    // Windows and phones reload what depends on the profile (SPEC → Profiles → Switching).
    changed: () => {
      emit({ type: 'profiles', state: profilesService.state() })
      emit({ type: 'projects' })
      agentClis.changed?.('claude')
    }
  })
  // The first start with profiles writes them (SPEC → Profiles → Upgrading): an upgraded install's
  // Default adopts the agents it used, with their own logins and history; a new one's is empty.
  if (settingsFile.state().global.profiles === undefined) {
    const names = new Map([...listAgents(), ...(settingsFile.state().global.customAgents ?? [])].map((a) => [a.id, a.name]))
    const profiles = initialProfiles({
      upgraded: store.listSessions({ forks: true }).length > 0 || store.listProjects().length > 0,
      usedAgents: store.usedAgents(),
      customAgents: (settingsFile.state().global.customAgents ?? []).map((a) => a.id),
      defaultAgent: settingsFile.state().global.defaultAgent,
      agentName: (id) => names.get(id) ?? id
    })
    try {
      settingsFile.update({ global: { profiles } })
    } catch (err) {
      console.error('[gloss] could not write the first profiles to settings.json', err)
    }
  } else if (settingsFile.state().global.profiles?.some((p) => p.color.toLowerCase() === RETIRED_GRAY)) {
    // Early builds gave Default a grey that is no longer offered; it gets the default color instead.
    try {
      settingsFile.update({ global: { profiles: settingsFile.state().global.profiles!.map((p) => p.color.toLowerCase() === RETIRED_GRAY ? { ...p, color: DEFAULT_PROFILE_COLOR } : p) } })
    } catch (err) {
      console.error('[gloss] could not recolor a profile in settings.json', err)
    }
  }
  profilesService.writeStatus()
  // Only installed copies update, and unsigned macOS builds can't (SPEC → Shipping).
  const updateLimit = !app.isPackaged ? 'dev' : process.platform === 'darwin' ? 'mac' : undefined
  updates = new Updates(app.getVersion(), updateLimit ? null : autoUpdater, (state) => emit({ type: 'updates', state }), updateLimit)
  updates.setAutomatic(settingsFile.state().global.autoUpdate !== false)
  for (const agent of settingsFile.state().global.customAgents ?? []) appliedCustomAgents.set(agent.id, agent)
  pendingCustomAgents.clear()
  nativeTheme.themeSource = settingsFile.state().global.theme
  shortcutBindings = settingsFile.state().global.shortcuts ?? {}
  setCaptureShortcut(settingsFile.state().global.captureShortcut)
  settingsFile.watch()
  pluginLibrary = new PluginLibrary({
    directory: join(dataDir, 'plugins'),
    agents: () => [...listAgents(), ...(settingsFile.state().global.customAgents ?? []).map(p => ({ id: p.id, name: p.name }))],
    // The window's profile's servers: the Plugins screen shows that profile.
    connections: () => profileMcpServers(settingsFile.state().global.profiles?.find((p) => p.id === currentProfileId()), settingsFile.state().global.mcpServers),
    busy: id => sessions?.isAgentBusy(id) ?? false,
    changed: (ids) => pluginRefresh.request(ids),
    settings: settingsFile.path
  })
  pluginLibrary.startWatching()
  sessions = new SessionManager({
    store,
    emit,
    // `run` names the agent and the profile whose account it runs as (see runId).
    getAgentConfig: (run) => {
      const { agent: id, profile } = parseRun(run)
      const plugins = profilePlugins(settingsFile.state().global.profiles?.find((p) => p.id === profile))
      const config = pluginLibrary!.configureAgent(id === 'opencode'
        ? openCode.config(settingsFile.state().global.opencodeExecutable)
        : id.startsWith('custom:') ? (() => {
          const custom = appliedCustomAgents.get(id)
          if (!custom) throw new Error('This custom agent was removed. Restore it with the same ID in Settings > Agents to resume this conversation.')
          return customAgentSupport.config(custom)
        })() : getAgentConfig(id), plugins)
      return profile === DEFAULT_PROFILE_ID ? config : { ...config, profile }
    },
    currentProfile: currentProfileId,
    hasAgent: (run) => {
      const { agent, profile } = parseRun(run)
      const profiles = settingsFile.state().global.profiles
      return !profiles || !!profiles.find((p) => p.id === profile)?.agents[agent]
    },
    mcpServers: (_cwd, profile) => profileMcpServers(settingsFile.state().global.profiles?.find((p) => p.id === profile), settingsFile.state().global.mcpServers),
    mcpAskEnv: (sessionId) => mcpAsk.env(sessionId),
    autoContinueAtUsageLimit: () => settingsFile.state().global.autoContinueAtUsageLimit === true,
    planUsage: usageFor,
    permissionMode: (cwd) => {
      const state = settingsFile.state()
      const project = projectSettings(state.projects, cwd).permissionMode
      return project && project !== 'inherit' ? project : state.global.permissionMode
    },
    agentEnv: accountEnv,
    withCli,
    connect: async (config, env, handlers) => {
      const launch = await withCli(config, env)
      return AgentConnection.start(launch.config, launch.env, handlers)
    },
    runInTerminal,
    versionControl: (cwd) => projectSettings(settingsFile.state().projects, cwd).versionControl ?? 'git',
    worktreeSettings: (project) => {
      const p = projectSettings(settingsFile.state().projects, project)
      return { base: p.worktreeBase, setup: p.worktreeSetup, place: p.versionControl === 'perforce' ? 'folder' : p.newSessionPlace, branchPrefix: p.worktreeBranchPrefix }
    },
    placeRemoved: (project) => {
      settingsFile.update({ project: { path: project, values: { newSessionPlace: 'folder' } } })
    },
    trash: (path) => shell.trashItem(path),
    // SPEC → Chats: a chosen vault is used only while it's an existing folder; without one,
    // Gloss's own in Documents, made when the first chat starts.
    chats: {
      root: chatsFolder(settingsFile.state().path),
      // The caller's profile's vault; a profile other than Default without one gets its own folder.
      vault: () => {
        const profile = settingsFile.state().global.profiles?.find((p) => p.id === currentProfileId())
        const vault = profileSecondBrain(profile, settingsFile.state().global.secondBrain).trim()
        if (!vault) return ownVaultFolder(profile?.id)
        return isAbsolute(vault) && isFolder(vault) ? vault : null
      },
      prepare: (vault) => mkdirSync(vault, { recursive: true })
    }
  })
  registerIpc(sessions, settingsFile)
  void importLegacyChime(settingsFile)
  phone = new PhoneService({
    dataDir,
    // The phone client is a page of the renderer build (SPEC → Remote and mobile).
    staticDir: join(__dirname, '../renderer'),
    store,
    phoneApi,
    calls: {
      info: () => {
        const g = settingsFile.state().global
        return { machine: phone?.status().machine ?? null, defaultAgent: g.defaultAgent, theme: g.theme, sessionOrder: g.sessionOrder }
      },
      activity: () => sessions?.activity() ?? {}
    },
    onStatus: (status) => emit({ type: 'phone', status })
  })
  void phone.apply(settingsFile.state().global.phoneAccess ?? false, settingsFile.state().global.phonePort ?? 8443)
  powerMonitor.on('resume', () => phone?.woke())
  nativeTheme.on('updated', updateTitleBar)
  background = new Background({ icon: process.platform === 'win32' ? iconIco : iconPng, open: showGloss, quit: () => app.quit() })
  background.apply(backgroundSettings(settingsFile.state().global))
  createWindow(closesToTray() && startedAtLogin(process.argv))
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
    else if (trayHidden.size > 0) showGloss()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

app.on('will-quit', () => globalShortcut.unregisterAll())

app.on('before-quit', (event) => {
  if (!guardClose(event, () => app.quit())) return
  quitting = true
  void phone?.dispose()
  background?.dispose()
  settings?.close()
  updates?.dispose()
  pluginLibrary?.close()
  void sessions?.dispose()
  void mcpAsk.stop()
  store?.close()
})
