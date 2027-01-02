// Account folders and environments (SPEC → Profiles → On disk). Each account of Claude Code
// and Codex gets its own config folder, which holds its login; the history in it is linked to
// one folder per profile and agent, so every account of an agent in a profile continues the
// same conversations and no two profiles share any. No Electron imports.

import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, rmdirSync, statSync, symlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Account, Profile } from '../shared/profiles'
import type { AccountSecrets } from './credentials'

/** What each agent keeps in its config folder, and which parts are the profile's rather than the account's. */
type FolderAgent = {
  /** The variable naming the config folder. */
  homeVar: string
  /** The agent's own folder when `homeVar` isn't set. */
  nativeHome(home: string): string
  /** Folders of history, linked from each account folder to the profile's. */
  shared: readonly string[]
  /** The user's settings and instructions, copied into an account folder when the agent starts (files can't be linked without admin rights on Windows). */
  copied: readonly string[]
  /** Variables pointing at the profile's shared folder itself. */
  sharedVars?: readonly string[]
  /** Provider variables from Gloss's own environment that must not reach an account of another kind. */
  provider: readonly string[]
}

const FOLDER_AGENTS: Record<string, FolderAgent> = {
  claude: {
    homeVar: 'CLAUDE_CONFIG_DIR',
    nativeHome: (home) => join(home, '.claude'),
    // The login is `.credentials.json` and `.claude.json` (oauthAccount); transcripts are in
    // `projects`, rewind checkpoints in `file-history`, plans and todos beside them.
    shared: ['projects', 'file-history', 'todos', 'plans'],
    copied: ['settings.json', 'CLAUDE.md'],
    provider: [
      'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_OAUTH_TOKEN',
      'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY',
      'AWS_BEARER_TOKEN_BEDROCK', 'ANTHROPIC_VERTEX_PROJECT_ID', 'CLOUD_ML_REGION',
      'ANTHROPIC_FOUNDRY_RESOURCE', 'ANTHROPIC_FOUNDRY_API_KEY'
    ]
  },
  codex: {
    homeVar: 'CODEX_HOME',
    nativeHome: (home) => join(home, '.codex'),
    // The login is `auth.json`; rollouts are in `sessions`, and the thread index and history in
    // SQLite files that can't be linked (SQLite's WAL files sit beside the path it opened), so
    // CODEX_SQLITE_HOME points every account at the profile's folder.
    shared: ['sessions', 'archived_sessions'],
    copied: ['config.toml', 'AGENTS.md'],
    sharedVars: ['CODEX_SQLITE_HOME'],
    provider: [
      'OPENAI_API_KEY', 'CODEX_API_KEY', 'OPENAI_BASE_URL',
      'MODEL_PROVIDER', 'AWS_BEARER_TOKEN_BEDROCK', 'GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_LOCATION', 'AZURE_OPENAI_API_KEY'
    ]
  }
}

/**
 * Provider variables of the agents without a config folder, dropped from Gloss's environment for
 * their cloud accounts (an env account keeps what Gloss was started with, as before profiles).
 */
const CLOUD_PROVIDER_VARS: Record<string, readonly string[]> = {
  antigravity: [
    'AGY_LLM_GATEWAY_URL', 'AGY_LLM_GATEWAY_API_KEY', 'AGY_LLM_GATEWAY_HEADERS', 'AGY_LLM_GATEWAY_MODELS', 'AGY_LLM_GATEWAY_WIRE_PROTOCOL',
    'AGY_LLM_GATEWAY_TIER_FLASH_LITE', 'AGY_LLM_GATEWAY_TIER_FLASH', 'AGY_LLM_GATEWAY_TIER_PRO'
  ],
  opencode: [
    'AWS_PROFILE', 'AWS_BEARER_TOKEN_BEDROCK', 'GOOGLE_CLOUD_PROJECT', 'GOOGLE_VERTEX_PROJECT', 'VERTEX_LOCATION', 'GOOGLE_CLOUD_LOCATION',
    'GOOGLE_VERTEX_LOCATION', 'AZURE_RESOURCE_NAME', 'AZURE_API_KEY'
  ]
}

export type AccountEnv = {
  /** Variables to set. */
  set: Record<string, string>
  /** Variables from Gloss's environment to drop. */
  unset: string[]
  /** Codex settings merged into `CODEX_CONFIG`, which codex-acp passes to Codex as `-c` overrides (an Azure OpenAI account's provider and model). */
  codexConfig?: Record<string, unknown>
  /** OpenCode settings merged into `OPENCODE_CONFIG_CONTENT` (a cloud account's provider, models and options). */
  openCodeConfig?: Record<string, unknown>
}

/** Codex's settings for an Azure OpenAI account: a provider at the resource's v1 endpoint, and its deployment as the model. */
export function azureCodexConfig(resource: string, deployment: string): Record<string, unknown> {
  const url = /^https:\/\//i.test(resource) ? resource.replace(/\/+$/, '') : `https://${resource}.openai.azure.com`
  const base = /\/openai\/v1$/i.test(url) ? url : `${url}/openai/v1`
  return {
    model: deployment,
    model_providers: { azure: { name: 'Azure OpenAI', base_url: base, env_key: 'AZURE_OPENAI_API_KEY', wire_api: 'responses' } }
  }
}

/** Azure's OpenAI-compatible base for Antigravity's gateway, which appends `/v1/chat/completions`. */
export function azureGatewayUrl(resource: string): string {
  const url = /^https:\/\//i.test(resource) ? resource.replace(/\/+$/, '').replace(/\/v1$/i, '') : `https://${resource}.openai.azure.com`
  return /\/openai$/i.test(url) ? url : `${url}/openai`
}

/**
 * OpenCode's Azure provider base URL for an endpoint given as a URL: its SDK adds `/v1` and the
 * api-version only for `*.openai.azure.com` hosts, and appends the path as-is for others.
 */
export function azureOpenCodeBase(url: string): string {
  const trimmed = url.replace(/\/+$/, '')
  if (/\.openai\.azure\.com$/i.test(new URL(trimmed).hostname)) {
    const base = trimmed.replace(/\/v1$/i, '')
    return /\/openai$/i.test(base) ? base : `${base}/openai`
  }
  return /\/openai\/v1$/i.test(trimmed) ? trimmed : `${trimmed.replace(/\/openai$/i, '')}/openai/v1`
}

const OPENCODE_PROVIDER: Record<string, string> = { bedrock: 'amazon-bedrock', vertex: 'google-vertex', azure: 'azure' }

/**
 * OpenCode's settings for a cloud account: only that provider in the model picker, and for Azure
 * its deployments (the first as the default and for titles) and the Chat Completions routes,
 * which non-OpenAI deployments need. On Bedrock and Vertex OpenCode's own catalog is the list.
 */
export function openCodeCloudConfig(account: Account): Record<string, unknown> {
  const id = OPENCODE_PROVIDER[account.provider ?? '']
  const first = account.models?.[0]
  const provider: Record<string, unknown> = {}
  if (account.provider === 'azure') {
    const options: Record<string, unknown> = { useCompletionUrls: true }
    if (/^https:\/\//i.test(account.resource ?? '')) options.baseURL = azureOpenCodeBase(account.resource!)
    provider.options = options
  }
  // Listed deployments join the provider's catalog entries (which keep their details); names the
  // catalog lacks become pickable too. An unknown default model would otherwise be replaced by
  // another one without a word.
  if (account.models?.length) provider.models = Object.fromEntries(account.models.map((m) => [m, {}]))
  return {
    enabled_providers: [id],
    ...(first ? { model: `${id}/${first}`, small_model: `${id}/${first}` } : {}),
    ...(Object.keys(provider).length ? { provider: { [id]: provider } } : {})
  }
}

const UNION_KEYS = ['instructions', 'skills', 'plugin', 'plugins']
const MERGED_KEYS = ['agent', 'agents', 'mcp', 'provider']

/**
 * Merges OpenCode settings into others: lists of paths are joined, agents, MCP servers and
 * providers merged by name (a provider's options and models one level deeper), anything else
 * replaced by `patch`.
 */
export function mergeOpenCodeConfig(base: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base, ...patch }
  for (const key of UNION_KEYS) {
    if (Array.isArray(base[key]) && Array.isArray(patch[key])) out[key] = [...new Set([...(base[key] as unknown[]), ...(patch[key] as unknown[])])]
  }
  for (const key of MERGED_KEYS) {
    const a = base[key]
    const b = patch[key]
    if (!isRecord(a) || !isRecord(b)) continue
    const merged: Record<string, unknown> = { ...a }
    for (const [name, value] of Object.entries(b)) {
      const before = merged[name]
      if (key === 'provider' && isRecord(before) && isRecord(value)) {
        const entry: Record<string, unknown> = { ...before, ...value }
        for (const inner of ['options', 'models']) if (isRecord(before[inner]) && isRecord(value[inner])) entry[inner] = { ...before[inner], ...value[inner] }
        merged[name] = entry
      } else merged[name] = value
    }
    out[key] = merged
  }
  return out
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export type AccountsOptions = {
  /** Gloss's data folder: profile folders go in `profiles/`. */
  dataDir: string
  home?: string
  /** Gloss's own environment: the agents' own folders, and keys named by `keyEnv`. */
  env?: NodeJS.ProcessEnv
}

export class Accounts {
  private readonly home: string
  private readonly glossEnv: NodeJS.ProcessEnv

  constructor(private readonly opts: AccountsOptions) {
    this.home = opts.home ?? homedir()
    this.glossEnv = opts.env ?? process.env
  }

  /** The agent's own config folder, where an upgraded install's login and history are. */
  nativeHome(agent: string): string | undefined {
    const a = FOLDER_AGENTS[agent]
    if (!a) return undefined
    return this.glossEnv[a.homeVar] || a.nativeHome(this.home)
  }

  /** The profile's folder of the agent's history: the agent's own folder when the profile has its native account. */
  sharedHome(profile: Profile, agent: string): string | undefined {
    if (!FOLDER_AGENTS[agent]) return undefined
    const native = profile.agents[agent]?.accounts.some((a) => a.native)
    return native ? this.nativeHome(agent) : join(this.opts.dataDir, 'profiles', profile.id, agent, 'shared')
  }

  /** The account's config folder; undefined for agents without one (OpenCode, Antigravity, custom agents). */
  accountHome(profile: Profile, agent: string, account: Account): string | undefined {
    if (!FOLDER_AGENTS[agent]) return undefined
    if (account.native) return this.nativeHome(agent)
    return join(this.opts.dataDir, 'profiles', profile.id, agent, 'accounts', account.id)
  }

  /**
   * Makes the account's folder and its links to the profile's history, and refreshes the copied
   * settings files. Run before the agent starts with this account.
   */
  prepare(profile: Profile, agent: string, account: Account): void {
    const a = FOLDER_AGENTS[agent]
    if (!a || account.native) return
    const home = this.accountHome(profile, agent, account)!
    const shared = this.sharedHome(profile, agent)!
    mkdirSync(home, { recursive: true })
    mkdirSync(shared, { recursive: true })
    for (const name of a.shared) link(join(shared, name), join(home, name))
    for (const name of a.copied) {
      const from = join(shared, name)
      const to = join(home, name)
      if (existsSync(from) && (!existsSync(to) || statSync(from).mtimeMs > statSync(to).mtimeMs)) copyFileSync(from, to)
    }
  }

  /**
   * The variables that start the agent as this account. A native account changes nothing: the
   * agent runs as it did before profiles. Throws when a key the account needs is missing.
   */
  environment(profile: Profile, agent: string, account: Account, secrets: AccountSecrets): AccountEnv {
    if (account.native) return { set: {}, unset: [] }
    const a = FOLDER_AGENTS[agent]
    const set: Record<string, string> = {}
    const unset = [...(a?.provider ?? []), ...(account.kind === 'cloud' ? CLOUD_PROVIDER_VARS[agent] ?? [] : [])]
    let codexConfig: Record<string, unknown> | undefined
    let openCodeConfig: Record<string, unknown> | undefined
    if (a) {
      set[a.homeVar] = this.accountHome(profile, agent, account)!
      for (const name of a.sharedVars ?? []) set[name] = this.sharedHome(profile, agent)!
    }
    const key = (): string => {
      const value = account.keyEnv ? this.glossEnv[account.keyEnv] : secrets.key
      if (!value) throw new Error(account.keyEnv
        ? `${account.name} reads its key from ${account.keyEnv}, which isn't set.`
        : `${account.name} has no key. Add it in Settings > Profiles.`)
      return value
    }
    if (account.kind === 'apiKey') {
      if (agent === 'claude') set.ANTHROPIC_API_KEY = key()
      else if (agent === 'codex') set.CODEX_API_KEY = key()
    } else if (account.kind === 'cloud' && agent === 'claude') {
      if (account.provider === 'bedrock') {
        set.CLAUDE_CODE_USE_BEDROCK = '1'
        set.AWS_REGION = account.region!
        if (account.awsProfile) set.AWS_PROFILE = account.awsProfile
        else set.AWS_BEARER_TOKEN_BEDROCK = key()
      } else if (account.provider === 'vertex') {
        set.CLAUDE_CODE_USE_VERTEX = '1'
        set.CLOUD_ML_REGION = account.region!
        set.ANTHROPIC_VERTEX_PROJECT_ID = account.project!
      } else if (account.provider === 'foundry') {
        set.CLAUDE_CODE_USE_FOUNDRY = '1'
        set.ANTHROPIC_FOUNDRY_RESOURCE = account.resource!
        // Without a key, Claude Code signs in with Azure's default credentials.
        const value = account.keyEnv ? this.glossEnv[account.keyEnv] : secrets.key
        if (value) set.ANTHROPIC_FOUNDRY_API_KEY = value
      }
    } else if (account.kind === 'cloud' && agent === 'codex') {
      // Codex's built-in providers (`amazon-bedrock`, `gcp`) and a custom one for Azure, picked with
      // codex-acp's MODEL_PROVIDER; nothing is written to Codex's config.toml.
      if (account.provider === 'bedrock') {
        set.MODEL_PROVIDER = 'amazon-bedrock'
        set.AWS_REGION = account.region!
        if (account.awsProfile) set.AWS_PROFILE = account.awsProfile
        else set.AWS_BEARER_TOKEN_BEDROCK = key()
      } else if (account.provider === 'vertex') {
        // Credentials come from the gcloud application-default login.
        set.MODEL_PROVIDER = 'gcp'
        set.GOOGLE_CLOUD_PROJECT = account.project!
        set.GOOGLE_CLOUD_LOCATION = account.region!
      } else if (account.provider === 'azure') {
        set.MODEL_PROVIDER = 'azure'
        set.AZURE_OPENAI_API_KEY = key()
        codexConfig = azureCodexConfig(account.resource!, account.deployment!)
      }
    } else if (account.kind === 'cloud' && agent === 'antigravity') {
      // Antigravity's enterprise model gateway, speaking Chat Completions: it posts to
      // `<url>/v1/chat/completions` with the key as a bearer token, and offers only the listed models.
      const models = account.models ?? []
      const secret = key()
      if (account.provider === 'bedrock') set.AGY_LLM_GATEWAY_URL = `https://bedrock-mantle.${account.region!}.api.aws`
      else if (account.provider === 'azure') {
        set.AGY_LLM_GATEWAY_URL = azureGatewayUrl(account.resource!)
        set.AGY_LLM_GATEWAY_HEADERS = `api-key: ${secret}`
      } else if (account.provider === 'gateway') set.AGY_LLM_GATEWAY_URL = account.url!.replace(/\/+$/, '')
      set.AGY_LLM_GATEWAY_API_KEY = secret
      set.AGY_LLM_GATEWAY_WIRE_PROTOCOL = 'openai'
      set.AGY_LLM_GATEWAY_MODELS = models.join(',')
      // Subagents and titles otherwise ask for Gemini tiers the cloud doesn't serve.
      if (models[0]) for (const tier of ['FLASH_LITE', 'FLASH', 'PRO']) set[`AGY_LLM_GATEWAY_TIER_${tier}`] = models[0]
    } else if (account.kind === 'cloud' && agent === 'opencode') {
      if (account.provider === 'bedrock') {
        set.AWS_REGION = account.region!
        if (account.awsProfile) set.AWS_PROFILE = account.awsProfile
        else set.AWS_BEARER_TOKEN_BEDROCK = key()
      } else if (account.provider === 'vertex') {
        // Credentials come from the gcloud application-default login.
        set.GOOGLE_CLOUD_PROJECT = account.project!
        set.VERTEX_LOCATION = account.region!
      } else if (account.provider === 'azure') {
        if (!/^https:\/\//i.test(account.resource!)) set.AZURE_RESOURCE_NAME = account.resource!
        set.AZURE_API_KEY = key()
      }
      openCodeConfig = openCodeCloudConfig(account)
    } else if (account.kind === 'env') {
      for (const name of account.variables ?? []) {
        const value = secrets.variables?.[name]
        if (value !== undefined) set[name] = value
      }
    }
    return { set, unset: unset.filter((name) => !(name in set)), ...(codexConfig ? { codexConfig } : {}), ...(openCodeConfig ? { openCodeConfig } : {}) }
  }
}

/**
 * Applies an account's variables to an environment. Its Codex settings are merged into the
 * `CODEX_CONFIG` already there (the user's own and Gloss's plugin hooks and subagents), its
 * providers beside theirs. OpenCode's settings, from a cloud account or an `OPENCODE_CONFIG_CONTENT`
 * in an env account, are merged into the one Gloss built (its instructions, skills and subagents).
 */
export function withAccountEnv(base: NodeJS.ProcessEnv, account: AccountEnv): NodeJS.ProcessEnv {
  const env = { ...base }
  for (const name of account.unset) delete env[name]
  const next: NodeJS.ProcessEnv = { ...env, ...account.set }
  const ownOpenCode = account.set.OPENCODE_CONFIG_CONTENT
  if ((ownOpenCode !== undefined || account.openCodeConfig) && env.OPENCODE_CONFIG_CONTENT !== undefined) {
    const parse = (raw: string, what: string): Record<string, unknown> => {
      let value: unknown
      try { value = JSON.parse(raw) } catch { value = undefined }
      if (!isRecord(value)) throw new Error(`${what} must be a JSON object.`)
      return value
    }
    let merged = parse(env.OPENCODE_CONFIG_CONTENT, 'OPENCODE_CONFIG_CONTENT')
    if (ownOpenCode !== undefined) merged = mergeOpenCodeConfig(merged, parse(ownOpenCode, "The account's OPENCODE_CONFIG_CONTENT"))
    if (account.openCodeConfig) merged = mergeOpenCodeConfig(merged, account.openCodeConfig)
    next.OPENCODE_CONFIG_CONTENT = JSON.stringify(merged)
  } else if (account.openCodeConfig) {
    next.OPENCODE_CONFIG_CONTENT = JSON.stringify(account.openCodeConfig)
  }
  if (account.codexConfig) {
    let own: Record<string, unknown> = {}
    try {
      const parsed: unknown = JSON.parse(env.CODEX_CONFIG ?? '{}')
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) own = parsed as Record<string, unknown>
    } catch {
      // Not JSON: codex-acp couldn't read it either, so the account's settings stand alone.
    }
    const providers = typeof own.model_providers === 'object' && own.model_providers !== null ? own.model_providers : {}
    const extra = account.codexConfig.model_providers as Record<string, unknown> | undefined
    next.CODEX_CONFIG = JSON.stringify({ ...own, ...account.codexConfig, ...(extra ? { model_providers: { ...providers, ...extra } } : {}) })
  }
  return next
}

/**
 * Links `path` to the folder `target`: a directory junction on Windows (no admin rights needed),
 * a symbolic link elsewhere. An empty folder already at `path` is replaced; one with content is
 * left alone, so nothing is lost.
 */
function link(target: string, path: string): void {
  mkdirSync(target, { recursive: true })
  let stat
  try {
    stat = lstatSync(path)
  } catch {
    stat = undefined
  }
  if (stat?.isSymbolicLink()) return
  if (stat?.isDirectory()) {
    if (readdirSync(path).length > 0) return
    rmdirSync(path)
  } else if (stat) return
  symlinkSync(target, path, 'junction')
}
