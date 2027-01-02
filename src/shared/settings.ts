// Gloss's settings (SPEC → Settings): their types and one table describing each field.
// The main process validates the file and generates its JSON Schema from the table;
// the renderer builds the settings screen from it. Pure data, no Node or DOM imports.

import { bindingFor } from './commands'
import { sameFolder } from './paths'

export function projectSettings(projects: Record<string, ProjectSettings>, cwd: string): ProjectSettings {
  const key = Object.keys(projects).find((p) => sameFolder(p, cwd))
  return key ? projects[key] : {}
}

export type ThemeSetting = 'system' | 'light' | 'dark'

export type SessionOrder = 'created' | 'activity'

/**
 * The permission mode new sessions start in (SPEC → Permission modes). `bypass`: the
 * agent's bypass mode, or Gloss's auto-approval for an agent without one. `agent`: the
 * agent's own default mode, which asks before acting where the agent does.
 */
export type PermissionModeSetting = 'bypass' | 'agent'

export const DEFAULT_EXTERNAL_EDITOR = 'code -g {file}:{line}'

/** Starts a capture from anywhere (SPEC → Visual feedback). Rarely taken by other apps, unlike Ctrl+Shift+S (Save As). */
export const DEFAULT_CAPTURE_SHORTCUT = bindingFor('capture')

/** Commands use each editor's CLI launcher, which must be installed on PATH. */
export const EDITOR_PRESETS = [
  { label: 'Visual Studio Code', value: DEFAULT_EXTERNAL_EDITOR },
  { label: 'VS Code Insiders', value: 'code-insiders -g {file}:{line}' },
  { label: 'Cursor', value: 'cursor -g {file}:{line}' },
  { label: 'Windsurf', value: 'windsurf -g {file}:{line}' },
  { label: 'VSCodium', value: 'codium -g {file}:{line}' },
  { label: 'Zed', value: 'zed {file}:{line}' },
  { label: 'Sublime Text', value: 'subl {file}:{line}' },
  { label: 'Notepad++', value: 'notepad++ -n{line} {file}' },
  { label: 'Notepad', value: 'notepad {file}' },
  { label: 'Kate', value: 'kate --line {line} {file}' },
  { label: 'System default app', value: '' }
] as const

export type GlobalSettings = {
  defaultAgent: string
  customAgents?: import('./customAgents').CustomAgent[]
  /** Profiles: data boundaries, each with its agents and their accounts (SPEC → Profiles). Gloss writes Default on first start. */
  profiles?: import('./profiles').Profile[]
  /** Empty or omitted discovers an installed native OpenCode executable. */
  opencodeExecutable?: string
  /** Check for and download Gloss updates in the background (SPEC → Shipping). Omitted means on. */
  autoUpdate?: boolean
  /** Empty or omitted finds an installed Claude Code (SPEC → Shipping). */
  claudeExecutable?: string
  /** Empty or omitted finds an installed Codex CLI or Codex app. */
  codexExecutable?: string
  /** Empty or omitted finds an installed Antigravity CLI (`agy`). */
  antigravityExecutable?: string
  /** Light, dark, or whatever the system uses. */
  theme: ThemeSetting
  /** How the sidebar sorts a project's sessions. */
  sessionOrder: SessionOrder
  /** Play a sound when a turn finishes in a session that isn't in front of the user. */
  turnEndSound: boolean
  /** An imported sound's file name in Gloss's chimes folder, played instead of the built-in chime; empty or omitted for the built-in one. */
  chimeSound?: string
  /** How loud the chime plays, 0 to 100; omitted means 100. */
  chimeVolume?: number
  /** Show web (http and https) images in messages, fetched by the main process (SPEC → Security, Markdown images); omitted means off. */
  remoteImages?: boolean
  /** The permission mode new sessions start in. */
  permissionMode: PermissionModeSetting
  /** The command that opens a file in the user's editor (`{file}`, `{line}`); empty for the system's default app. */
  externalEditor: string
  /** Tools made available to all agents in every project. */
  mcpServers: import('./mcp').McpServer[]
  /** New reviews open in their own window (SPEC → Review sessions); omitted means on. */
  reviewWindow?: boolean
  /** The key combination that starts a capture, in Gloss or any app (an Electron accelerator); empty turns it off. */
  shortcuts?: Record<string, string>
  captureShortcut?: string
  /** Paired phones may connect over Tailscale (SPEC → Remote and mobile). */
  phoneAccess?: boolean
  /** The port the phone bridge listens on. */
  phonePort?: number
  /** Closing the main window leaves Gloss running in the tray (SPEC → Session windows); omitted means on. */
  closeToTray?: boolean
  /** Start Gloss, in the tray, when the user signs in to the computer. */
  startAtLogin?: boolean
  /** Keep the computer from sleeping (not the display) while Gloss runs. */
  keepAwake?: boolean
  /** Automatically wait for a known usage limit reset and continue the session for Claude Code, Codex and Antigravity. */
  autoContinueAtUsageLimit?: boolean
  /** Where new projects and GitHub clones go; empty or omitted for the Desktop folder. */
  projectsFolder?: string
  /** The Obsidian vault Chats work in (SPEC → Chats); empty or omitted for Documents\Chats (an existing Documents\Second Brain is kept). */
  secondBrain?: string
}

/** Settings for one project folder, under `projects` keyed by its path. */
export type ProjectSettings = {
  versionControl?: 'git' | 'perforce'
  mcpServers?: import('./mcp').McpServer[]
  /** An existing Obsidian vault's name or ID; empty hides its shortcut. */
  obsidianVault?: string
  /** Overrides the global permission mode for new sessions here; `inherit` (or omitted) uses it. */
  permissionMode?: PermissionModeSetting | 'inherit'
  /** The branch new worktrees start from; empty (or omitted) for the project folder's current branch (SPEC → Worktrees). */
  worktreeBase?: string
  /** Run in each new worktree before its first turn; empty for none. */
  worktreeSetup?: string
  /** What new worktrees' branch names start with; empty (or omitted) for `gloss/`. */
  worktreeBranchPrefix?: string
  /** Where New session starts: `folder` (default), `worktree` (a new one) or an existing worktree's path. */
  newSessionPlace?: string
}

export type SettingField = {
  key: string
  scope: 'global' | 'project'
  type: 'boolean' | 'enum' | 'string' | 'mcp' | 'customAgents' | 'profiles' | 'agent' | 'shortcut' | 'port' | 'bindings' | 'percent'
  label: string
  description: string
  /** For enum fields: the allowed values and how the screen labels them. */
  options?: readonly { value: string; label: string }[]
  /** For string fields: shown when empty, and values the screen suggests. */
  placeholder?: string
  suggestions?: readonly string[]
  /** Set elsewhere in the window, so the settings screen doesn't list it. */
  hidden?: boolean
  /** For global string fields: a folder, chosen with the native folder picker. */
  folder?: boolean
  /** For global string fields: a file with one of these extensions, chosen with the native file picker. */
  file?: { name: string; extensions: readonly string[] }
}

/** The audio formats Chromium decodes, for the chime sound picker. */
export const AUDIO_EXTENSIONS = ['mp3', 'wav', 'ogg', 'oga', 'opus', 'm4a', 'aac', 'flac', 'webm'] as const

export const SETTING_FIELDS: readonly SettingField[] = [
  { key: 'versionControl', scope: 'project', type: 'enum', label: 'Version control', description: 'Used for new reviews and project controls. Existing reviews keep their provider.', options: [{ value: 'git', label: 'Git' }, { value: 'perforce', label: 'Perforce' }] },
  { key: 'shortcuts', scope: 'global', type: 'bindings', label: 'Keyboard shortcuts', description: 'Changed command bindings; empty disables a command.', hidden: true },
  {
    key: 'customAgents', scope: 'global', type: 'customAgents', label: 'Custom ACP agents',
    description: 'Launch settings for custom ACP agents.', hidden: true
  },
  {
    key: 'profiles', scope: 'global', type: 'profiles', label: 'Profiles',
    description: 'Profiles keep work apart: each has its own agents, accounts and projects. Secrets go in credentials.json, never here.', hidden: true
  },
  {
    key: 'opencodeExecutable', scope: 'global', type: 'string', label: 'OpenCode executable',
    description: 'Native executable path. Empty finds an installed copy.',
    hidden: true
  },
  {
    key: 'autoUpdate', scope: 'global', type: 'boolean', label: 'Automatic updates',
    description: 'Check for updates and download them in the background.',
    hidden: true
  },
  {
    key: 'claudeExecutable', scope: 'global', type: 'string', label: 'Claude Code executable',
    description: 'Native executable path. Empty finds an installed copy.',
    hidden: true
  },
  {
    key: 'codexExecutable', scope: 'global', type: 'string', label: 'Codex executable',
    description: 'Native executable path. Empty finds an installed copy.',
    hidden: true
  },
  {
    key: 'antigravityExecutable', scope: 'global', type: 'string', label: 'Antigravity executable',
    description: 'Native executable path. Empty finds an installed copy.',
    hidden: true
  },
  {
    key: 'obsidianVault', scope: 'project', type: 'string', label: 'Obsidian vault',
    description: 'Vault name or ID. Empty hides its shortcut.',
    placeholder: 'Vault name or ID'
  },
  {
    key: 'mcpServers', scope: 'global', type: 'mcp', label: 'MCP servers',
    description: 'Shared tools. Applied next turn or resume.', hidden: true
  },
  {
    key: 'mcpServers', scope: 'project', type: 'mcp', label: 'MCP servers',
    description: 'Import legacy servers into global MCP settings.', hidden: true
  },
  {
    key: 'permissionMode',
    scope: 'global',
    type: 'enum',
    label: 'Permission mode',
    description: "How new sessions start. Bypass runs tools without asking; the agent's default asks first. Change it per session in the status line.",
    options: [
      { value: 'bypass', label: 'Bypass permissions' },
      { value: 'agent', label: "Agent's default" }
    ]
  },
  {
    key: 'permissionMode',
    scope: 'project',
    type: 'enum',
    label: 'Permission mode',
    description: 'How new sessions in this project start.',
    options: [
      { value: 'inherit', label: 'Same as global' },
      { value: 'bypass', label: 'Bypass permissions' },
      { value: 'agent', label: "Agent's default" }
    ]
  },
  {
    key: 'worktreeBase',
    scope: 'project',
    type: 'string',
    label: 'Worktree base branch',
    description: "The branch new worktrees start from. Empty uses the project folder's current branch. A remote branch (origin/main) is fetched first.",
    placeholder: "Project folder's branch"
  },
  {
    key: 'worktreeSetup',
    scope: 'project',
    type: 'string',
    label: 'Worktree setup command',
    description: "Runs in each new worktree before its first message is sent, for example npm install. Empty runs nothing.",
    placeholder: 'npm install'
  },
  {
    key: 'worktreeBranchPrefix',
    scope: 'project',
    type: 'string',
    label: 'Worktree branch prefix',
    description: "What new worktrees' branch names start with, for example dev/. Empty uses gloss/.",
    placeholder: 'gloss/'
  },
  {
    key: 'newSessionPlace', scope: 'project', type: 'string', label: 'New session starts in',
    description: 'Star a place in the New session menu: folder, worktree (a new one) or an existing worktree\'s path.', hidden: true
  },
  {
    key: 'turnEndSound',
    scope: 'global',
    type: 'boolean',
    label: 'Sound when a turn finishes',
    description: 'Chime for background completions and failures.'
  },
  {
    key: 'chimeSound', scope: 'global', type: 'string', label: 'Chime sound',
    description: 'Import your own sounds and pick one to play instead of the built-in chime.',
    placeholder: 'Built-in chime', file: { name: 'Audio', extensions: AUDIO_EXTENSIONS }
  },
  {
    key: 'remoteImages', scope: 'global', type: 'boolean', label: 'Show web images',
    description: 'Load images that messages link from the web. Gloss downloads them itself, without cookies, but the site sees your IP address and when you read the message.'
  },
  {
    key: 'chimeVolume', scope: 'global', type: 'percent', label: 'Chime volume',
    description: 'How loud the chime plays. Let go of the slider to hear it.'
  },
  {
    key: 'defaultAgent',
    scope: 'global',
    type: 'agent',
    label: 'Default agent',
    description: 'Star an agent in the New session menu.',
    options: [
      { value: 'claude', label: 'Claude Code' },
      { value: 'codex', label: 'Codex' },
      { value: 'antigravity', label: 'Antigravity' },
      { value: 'opencode', label: 'OpenCode' }
    ],
    hidden: true
  },
  {
    key: 'theme',
    scope: 'global',
    type: 'enum',
    label: 'Theme',
    description: 'System follows your device theme.',
    options: [
      { value: 'system', label: 'System' },
      { value: 'light', label: 'Light' },
      { value: 'dark', label: 'Dark' }
    ]
  },
  {
    key: 'sessionOrder',
    scope: 'global',
    type: 'enum',
    label: 'Session order',
    description:
      "Sort by creation time or recent activity.",
    options: [
      { value: 'created', label: 'Newest first' },
      { value: 'activity', label: 'Recent activity' }
    ]
  },
  {
    key: 'reviewWindow',
    scope: 'global',
    type: 'boolean',
    label: 'Open reviews in their own window',
    description: 'New reviews pop out instead of opening in the main window.'
  },
  {
    key: 'closeToTray', scope: 'global', type: 'boolean', label: 'Keep running in the tray',
    description: 'Closing the window leaves Gloss in the notification area, so agents and phones keep working. Quit from the tray icon.'
  },
  {
    key: 'startAtLogin', scope: 'global', type: 'boolean', label: 'Start when you sign in',
    description: 'Opens Gloss when you sign in to this computer, in the tray if it keeps running there.'
  },
  {
    key: 'keepAwake', scope: 'global', type: 'boolean', label: 'Keep this computer awake',
    description: 'Stops the computer sleeping while Gloss runs, so phones can reach it. The screen still turns off.'
  },
  {
    key: 'autoContinueAtUsageLimit', scope: 'global', type: 'boolean', label: 'Continue automatically when usage limits reset',
    description: 'When a session hits a usage limit with a known reset time, wait and continue automatically when the limit resets.'
  },
  {
    key: 'externalEditor',
    scope: 'global',
    type: 'string',
    label: 'External editor',
    description:
      'Open file links and review files in your editor. Custom commands replace {file} with the path and {line} with the line number. Use a command on PATH or a full executable path.',
    placeholder: DEFAULT_EXTERNAL_EDITOR,
  },
  {
    key: 'projectsFolder', scope: 'global', type: 'string', label: 'Projects folder',
    description: 'Where New project and Open from GitHub put projects.',
    placeholder: 'Desktop folder', folder: true
  },
  {
    key: 'secondBrain', scope: 'global', type: 'string', label: 'Chats folder',
    description: 'The folder (an Obsidian vault) Chats work in.',
    placeholder: 'Documents\\Chats', folder: true
  },
  {
    key: 'phoneAccess', scope: 'global', type: 'boolean', label: 'Allow phones to connect',
    description: 'Paired phones may use Gloss over Tailscale.', hidden: true
  },
  {
    key: 'phonePort', scope: 'global', type: 'port', label: 'Phone port',
    description: 'The port phones connect to (1024 to 65535).', hidden: true
  },
  {
    key: 'captureShortcut', hidden: true,
    scope: 'global',
    type: 'shortcut',
    label: 'Capture shortcut',
    description: 'Captures part of the screen for annotation.'
  }
]

export const SETTINGS_FILE = 'settings.json'
export const SCHEMA_FILE = 'settings.schema.json'
