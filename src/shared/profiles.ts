// Profiles and accounts (SPEC → Profiles): their types, validation and JSON Schema.
// A profile is a data boundary: its agents, each with its accounts, and its own projects.
// Secrets never live here (settings.json may be pushed to git); they go in credentials.json.
// Pure data, no Node or DOM imports.

import { CUSTOM_AGENT_ID } from './customAgents'
import { mcpError, type McpServer } from './mcp'

export type AccountKind = 'subscription' | 'apiKey' | 'cloud' | 'env'

export type CloudProvider = 'bedrock' | 'vertex' | 'foundry' | 'azure' | 'gateway'

/**
 * The clouds each agent's cloud accounts can use: Claude Code's own three; Codex's built-in Bedrock
 * and Vertex providers plus Azure OpenAI; OpenCode's Bedrock, Vertex and Azure providers; and
 * Antigravity's model gateway pointed at Bedrock's or Azure's Chat Completions, or any
 * OpenAI-compatible gateway.
 */
export function cloudProviders(agent: string): readonly CloudProvider[] {
  if (agent === 'claude') return ['bedrock', 'vertex', 'foundry']
  if (agent === 'codex') return ['bedrock', 'vertex', 'azure']
  if (agent === 'opencode') return ['bedrock', 'vertex', 'azure']
  if (agent === 'antigravity') return ['bedrock', 'azure', 'gateway']
  return []
}

/**
 * Whether the agent's cloud accounts on this provider list their models: Antigravity has no
 * catalog of its own, and Azure's deployment names can't be looked up with a key. The first is
 * the default. OpenCode knows Bedrock's and Vertex's models itself.
 */
export function cloudTakesModels(agent: string, provider: string | undefined): boolean {
  return agent === 'antigravity' || (agent === 'opencode' && provider === 'azure')
}

/** A gateway URL Antigravity accepts: https, or plain http on this machine. */
export function gatewayUrlOk(url: string): boolean {
  let u: URL
  try { u = new URL(url) } catch { return false }
  if (u.protocol === 'https:') return true
  return u.protocol === 'http:' && /^(localhost|127(\.\d{1,3}){3}|\[::1\])$/i.test(u.hostname)
}

export type Account = {
  id: string
  name: string
  kind: AccountKind
  /**
   * Uses the agent's own login and history folder (`~/.claude`, `~/.codex`), as Gloss did before
   * profiles. Only the Default profile of an upgraded install has these, one per agent.
   */
  native?: boolean
  /** apiKey, cloud: the name of a variable in Gloss's environment holding the key, instead of a key in credentials.json. */
  keyEnv?: string
  /** cloud */
  provider?: CloudProvider
  /** cloud: AWS region (Bedrock) or Google Cloud region (Vertex; Codex calls it the location, often `global`). */
  region?: string
  /** cloud, Bedrock: an AWS profile in ~/.aws; without it the key comes from credentials.json or `keyEnv`. */
  awsProfile?: string
  /** cloud, Vertex: the Google Cloud project; credentials come from the gcloud login. */
  project?: string
  /** cloud, Foundry and Azure OpenAI: the Azure resource name (Azure OpenAI also takes its endpoint URL). */
  resource?: string
  /** cloud, Azure OpenAI: the deployment Codex uses as its model. */
  deployment?: string
  /** cloud, Antigravity's OpenAI-compatible gateway: its base URL. */
  url?: string
  /** cloud, Antigravity and OpenCode's Azure: the models to offer (the cloud's model ids, or Azure deployments); the first is the default. */
  models?: string[]
  /** env: the variables' names; their values are in credentials.json. */
  variables?: string[]
}

export type ProfileAgent = {
  /** The account every session of this agent in the profile uses. */
  active: string
  accounts: Account[]
}

export type Profile = {
  id: string
  name: string
  /** `#rrggbb` */
  color: string
  /** Keyed by agent id: a built-in agent or a custom agent (`custom:...`). */
  agents: Record<string, ProfileAgent>
  /** Its MCP servers. Default's are the top-level `mcpServers` unless it has this list. */
  mcpServers?: McpServer[]
  /** The ids of the library's plugins on in this profile. Default has every plugin unless it has this list. */
  plugins?: string[]
  /** Its Chats vault (SPEC → Chats). Default's is the top-level `secondBrain` unless it has this. */
  secondBrain?: string
}

/** A profile's MCP servers: its own list, else (Default only) the top-level one. */
export function profileMcpServers(profile: Profile | undefined, global: McpServer[]): McpServer[] {
  if (!profile) return global
  return profile.mcpServers ?? (profile.id === DEFAULT_PROFILE_ID ? global : [])
}

/** The plugins on in a profile, or null for every plugin (Default without its own list). */
export function profilePlugins(profile: Profile | undefined): string[] | null {
  if (!profile) return null
  return profile.plugins ?? (profile.id === DEFAULT_PROFILE_ID ? null : [])
}

/** A profile's Chats vault setting: its own, else (Default only) the top-level one. Empty uses Gloss's own. */
export function profileSecondBrain(profile: Profile | undefined, global: string | undefined): string {
  if (!profile) return global ?? ''
  return profile.secondBrain ?? (profile.id === DEFAULT_PROFILE_ID ? global ?? '' : '')
}

/** The profile every install starts with, and the one existing projects and sessions belong to. */
export const DEFAULT_PROFILE_ID = 'default'
export const DEFAULT_PROFILE_COLOR = '#4f8ef7'

export const BUILT_IN_AGENTS = ['claude', 'codex', 'antigravity', 'opencode'] as const

export const ID = /^[a-z0-9][a-z0-9-]{0,63}$/
const COLOR = /^#[0-9a-fA-F]{6}$/
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
/** A cloud model id or deployment name: no spaces or commas (Antigravity takes them as a comma-separated list). */
export const MODEL_ID = /^[^\s,]+$/
/** Names that look like they hold a secret; the UI masks their values (display only). */
export const SECRET_NAME = /KEY|TOKEN|SECRET|PASSWORD/i

/**
 * The kinds of account each agent takes. Antigravity and OpenCode take cloud accounts beside
 * variables; custom agents manage their providers in their own config, so they take variables
 * only. Antigravity's subscription accounts aren't built yet.
 */
export function accountKinds(agent: string): readonly AccountKind[] {
  if (agent === 'claude') return ['subscription', 'apiKey', 'cloud', 'env']
  if (agent === 'codex') return ['subscription', 'apiKey', 'cloud', 'env']
  if (agent === 'antigravity' || agent === 'opencode') return ['cloud', 'env']
  return ['env']
}

export function isAgentId(agent: string): boolean {
  return (BUILT_IN_AGENTS as readonly string[]).includes(agent) || CUSTOM_AGENT_ID.test(agent)
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const optionalString = (a: Record<string, unknown>, key: string): boolean => a[key] === undefined || (typeof a[key] === 'string' && (a[key] as string).trim() !== '')

function accountError(agent: string, value: unknown): string | null {
  if (!isObject(value)) return 'expected an account object'
  const a = value
  if (typeof a.id !== 'string' || !ID.test(a.id)) return 'account id must be lowercase letters, digits or hyphens'
  if (typeof a.name !== 'string' || !a.name.trim()) return `account ${a.id}: enter a name`
  if (!accountKinds(agent).includes(a.kind as AccountKind)) return `account ${a.id}: kind must be one of ${accountKinds(agent).join(', ')}`
  if ('apiKey' in a || 'env' in a || 'key' in a || 'token' in a) return `account ${a.id}: secrets belong in credentials.json, not settings.json`
  if (a.native !== undefined && typeof a.native !== 'boolean') return `account ${a.id}: native must be true or false`
  if (a.native && a.kind !== 'subscription' && accountKinds(agent).includes('subscription')) return `account ${a.id}: only a subscription account can be native`
  for (const key of ['region', 'awsProfile', 'project', 'resource', 'deployment', 'url']) if (!optionalString(a, key)) return `account ${a.id}: ${key} must be a non-empty string`
  if (a.keyEnv !== undefined && (typeof a.keyEnv !== 'string' || !ENV_NAME.test(a.keyEnv))) return `account ${a.id}: keyEnv must be a variable name`
  if (a.kind === 'cloud') {
    const providers = cloudProviders(agent)
    if (!providers.includes(a.provider as CloudProvider)) return `account ${a.id}: provider must be ${providers.slice(0, -1).join(', ')} or ${providers.at(-1)}`
    const azure = a.provider === 'foundry' || a.provider === 'azure'
    if (!azure && a.provider !== 'gateway' && typeof a.region !== 'string') return `account ${a.id}: enter a region`
    if (a.provider === 'vertex' && typeof a.project !== 'string') return `account ${a.id}: enter a Google Cloud project`
    if (azure && typeof a.resource !== 'string') return `account ${a.id}: enter an Azure resource`
    if (a.provider === 'azure' && agent === 'codex' && typeof a.deployment !== 'string') return `account ${a.id}: enter the Azure deployment`
    if (a.provider === 'azure' && /^https?:/i.test(a.resource as string) && !/^https:\/\/[^\s/]+/i.test(a.resource as string)) return `account ${a.id}: the Azure endpoint must be an https URL`
    if (a.provider === 'gateway' && typeof a.url !== 'string') return `account ${a.id}: enter the gateway URL`
    if (a.provider === 'gateway' && !gatewayUrlOk(a.url as string)) return `account ${a.id}: the gateway URL must be https (plain http only on this machine)`
    if (agent === 'antigravity' && a.awsProfile !== undefined) return `account ${a.id}: Antigravity's Bedrock accounts take an API key, not an AWS profile`
    if (cloudTakesModels(agent, a.provider as string) && !Array.isArray(a.models)) return `account ${a.id}: list at least one ${agent === 'antigravity' ? 'model' : 'deployment'}`
  } else if (a.provider !== undefined) return `account ${a.id}: provider is only for cloud accounts`
  if (a.deployment !== undefined && !(a.provider === 'azure' && agent === 'codex')) return `account ${a.id}: deployment is only for Codex's Azure OpenAI accounts`
  if (a.url !== undefined && a.provider !== 'gateway') return `account ${a.id}: url is only for gateway accounts`
  if (a.models !== undefined) {
    if (a.kind !== 'cloud' || !cloudTakesModels(agent, a.provider as string)) return `account ${a.id}: models are only for Antigravity's cloud accounts and OpenCode's Azure accounts`
    if (!Array.isArray(a.models) || a.models.length === 0 || a.models.some((m) => typeof m !== 'string' || !MODEL_ID.test(m))) return `account ${a.id}: models must be a list of model ids (no spaces or commas)`
    if (new Set(a.models).size !== a.models.length) return `account ${a.id}: a model is listed twice`
  }
  if (a.variables !== undefined) {
    if (a.kind !== 'env') return `account ${a.id}: variables are only for env accounts`
    if (!Array.isArray(a.variables) || a.variables.some((v) => typeof v !== 'string' || !ENV_NAME.test(v))) return `account ${a.id}: variables must be a list of variable names`
    if (new Set(a.variables.map((v: string) => v.toUpperCase())).size !== a.variables.length) return `account ${a.id}: a variable is listed twice`
  }
  return null
}

function profileError(value: unknown): string | null {
  if (!isObject(value)) return 'expected a profile object'
  const p = value
  if (typeof p.id !== 'string' || !ID.test(p.id)) return 'profile id must be lowercase letters, digits or hyphens'
  if (typeof p.name !== 'string' || !p.name.trim()) return `profile ${p.id}: enter a name`
  if (typeof p.color !== 'string' || !COLOR.test(p.color)) return `profile ${p.id}: color must be #rrggbb`
  if (!isObject(p.agents)) return `profile ${p.id}: agents must be an object keyed by agent id`
  if (p.mcpServers !== undefined) {
    const error = mcpError(p.mcpServers)
    if (error) return `profile ${p.id}, mcpServers: ${error}`
  }
  if (p.plugins !== undefined && (!Array.isArray(p.plugins) || p.plugins.some((x) => typeof x !== 'string'))) return `profile ${p.id}: plugins must be a list of plugin ids`
  if (p.secondBrain !== undefined && typeof p.secondBrain !== 'string') return `profile ${p.id}: secondBrain must be a folder path`
  const accountIds = new Set<string>()
  const names = new Set<string>()
  for (const [agent, entry] of Object.entries(p.agents)) {
    if (!isAgentId(agent)) return `profile ${p.id}: unknown agent ${agent}`
    if (!isObject(entry) || !Array.isArray(entry.accounts)) return `profile ${p.id}, ${agent}: expected { active, accounts }`
    if (entry.accounts.length === 0) return `profile ${p.id}, ${agent}: an agent needs at least one account`
    for (const account of entry.accounts) {
      const error = accountError(agent, account)
      if (error) return `profile ${p.id}, ${agent}: ${error}`
      const a = account as Account
      if (accountIds.has(a.id)) return `profile ${p.id}: account id ${a.id} is used twice`
      accountIds.add(a.id)
      const name = a.name.trim().toLowerCase()
      if (names.has(name)) return `profile ${p.id}: two accounts are named ${a.name.trim()}`
      names.add(name)
    }
    if (entry.accounts.filter((a: Account) => a.native).length > 1) return `profile ${p.id}, ${agent}: only one account can be native`
    if (!entry.accounts.some((a: Account) => a.id === entry.active)) return `profile ${p.id}, ${agent}: active must name one of its accounts`
  }
  return null
}

/** Why `value` isn't a valid `profiles` setting, or null if it is. */
export function profilesError(value: unknown): string | null {
  if (!Array.isArray(value)) return 'expected an array of profiles'
  if (value.length === 0) return 'keep at least one profile'
  const ids = new Set<string>()
  const native = new Map<string, string>()
  for (const p of value) {
    const error = profileError(p)
    if (error) return error
    const profile = p as Profile
    if (ids.has(profile.id)) return `profile id ${profile.id} is used twice`
    ids.add(profile.id)
    // The agent's own folder holds one history: two profiles sharing it would share their data.
    for (const [agent, entry] of Object.entries(profile.agents)) {
      if (!entry.accounts.some((a) => a.native)) continue
      const other = native.get(agent)
      if (other) return `profiles ${other} and ${profile.id} both have a native ${agent} account; only one profile can use the agent's own folder`
      native.set(agent, profile.id)
    }
  }
  return null
}

/** The active account of an agent in a profile, if the profile has the agent. */
export function activeAccount(profile: Profile | undefined, agent: string): Account | undefined {
  const entry = profile?.agents[agent]
  return entry?.accounts.find((a) => a.id === entry.active)
}

const idPattern = ID.source

/** The JSON Schema for the `profiles` setting. */
export const profilesSchema = {
  type: 'array',
  minItems: 1,
  items: {
    type: 'object',
    required: ['id', 'name', 'color', 'agents'],
    properties: {
      id: { type: 'string', pattern: idPattern },
      name: { type: 'string', minLength: 1 },
      color: { type: 'string', pattern: COLOR.source },
      mcpServers: { type: 'array', description: "The profile's MCP servers, in the same format as the top-level mcpServers. Default uses the top-level list unless it has its own." },
      plugins: { type: 'array', items: { type: 'string' }, description: 'Ids of the library plugins on in this profile. Default has every plugin unless it has this list; other profiles start with none.' },
      secondBrain: { type: 'string', description: "The profile's Chats vault folder. Default uses the top-level secondBrain unless it has its own; empty uses Gloss's own folder." },
      agents: {
        type: 'object',
        propertyNames: { pattern: `^(claude|codex|antigravity|opencode|${CUSTOM_AGENT_ID.source.slice(1, -1)})$` },
        additionalProperties: {
          type: 'object',
          required: ['active', 'accounts'],
          properties: {
            active: { type: 'string', pattern: idPattern },
            accounts: {
              type: 'array',
              minItems: 1,
              items: {
                type: 'object',
                required: ['id', 'name', 'kind'],
                properties: {
                  id: { type: 'string', pattern: idPattern },
                  name: { type: 'string', minLength: 1 },
                  kind: { enum: ['subscription', 'apiKey', 'cloud', 'env'] },
                  native: { type: 'boolean', description: "Uses the agent's own login and history folder." },
                  keyEnv: { type: 'string', pattern: ENV_NAME.source, description: "A variable in Gloss's environment holding the key, instead of credentials.json." },
                  provider: { enum: ['bedrock', 'vertex', 'foundry', 'azure', 'gateway'], description: 'Claude Code: bedrock, vertex or foundry. Codex and OpenCode: bedrock, vertex or azure. Antigravity: bedrock, azure or gateway.' },
                  region: { type: 'string' },
                  awsProfile: { type: 'string' },
                  project: { type: 'string' },
                  resource: { type: 'string' },
                  deployment: { type: 'string', description: 'Azure OpenAI (Codex): the deployment used as the model.' },
                  url: { type: 'string', description: "Antigravity's gateway accounts: the OpenAI-compatible base URL (https, or http on this machine)." },
                  models: { type: 'array', items: { type: 'string', pattern: MODEL_ID.source }, description: "Required for Antigravity's cloud accounts and OpenCode's Azure accounts, and only for those: model ids (Azure: deployment names) to offer; the first is the default." },
                  variables: { type: 'array', items: { type: 'string', pattern: ENV_NAME.source }, description: 'Variable names; their values are in credentials.json.' }
                }
              }
            }
          }
        }
      }
    }
  }
}

/**
 * An agent process's id: one process per agent and profile, since each profile's agent runs as
 * that profile's account. Default's keeps the plain agent id, as before profiles.
 */
export function runId(agent: string, profile: string = DEFAULT_PROFILE_ID): string {
  return profile === DEFAULT_PROFILE_ID ? agent : `${agent}@${profile}`
}

/** The agent and profile of a process id made by `runId`. */
export function parseRun(run: string): { agent: string; profile: string } {
  const at = run.lastIndexOf('@')
  return at < 0 ? { agent: run, profile: DEFAULT_PROFILE_ID } : { agent: run.slice(0, at), profile: run.slice(at + 1) }
}

/** Whether an account can be used: signed in (subscriptions), has its key (API key, cloud), or nothing to check. */
export type AccountStatus = {
  /** Subscriptions: signed in, signed out, or null when Gloss can't tell (a login kept in the macOS keychain). */
  signedIn?: boolean | null
  /** Who is signed in and on what plan, as the agent's login files say ("you@example.com · Max"). */
  who?: string
  /** API key and cloud accounts: whether a key is stored or its variable is set. */
  hasKey?: boolean
}

/** The profiles, the main window's profile and each account's status, keyed `<profile>/<account>`. No secrets. */
export type ProfilesState = {
  profiles: Profile[]
  current: string
  status: Record<string, AccountStatus>
  /** Why the profiles can't be changed right now (settings.json has a problem), if they can't. */
  error?: string | null
}

/** An account's stored secrets as the desktop edit dialog sees them: never a key, only whether one is stored. */
export type AccountSecretsView = {
  hasKey: boolean
  /** Each variable's value; null for one whose name looks secret (shown masked) but that has a value. */
  variables: Record<string, string | null>
}

/** What the dialog saves: the account (a new one has an id from `newAccountId`) and any secrets typed. */
export type AccountDraft = {
  account: Account
  /** A new key; omitted keeps the stored one. */
  key?: string
  /** Every variable's value; a null keeps the stored value (a masked one left untouched). */
  variables?: Record<string, string | null>
}

/** The error for adding a folder that is another profile's project; the window parses it to offer a switch. */
export function projectConflictMessage(profile: string, path: string): string {
  return `This folder is a project of another profile (${profile}): ${path}`
}

export function parseProjectConflict(message: string): { profile: string; path: string } | null {
  const m = /is a project of another profile \(([a-z0-9-]+)\): (.+)$/.exec(message)
  return m ? { profile: m[1], path: m[2] } : null
}

/** A profile or account id from a name: lowercase letters, digits and hyphens, unique among `taken`. */
export function slugId(name: string, taken: Iterable<string>, fallback = 'profile'): string {
  const base = name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || fallback
  const used = new Set(taken)
  if (!used.has(base)) return base
  for (let n = 2; ; n++) if (!used.has(`${base}-${n}`)) return `${base}-${n}`
}

/** Why `name` can't be an account's name in the profile, or null. `except`: the account being renamed. */
export function accountNameProblem(profile: Profile, name: string, except?: string): string | null {
  const wanted = name.trim().toLowerCase()
  if (!wanted) return 'Enter a name'
  const taken = Object.values(profile.agents).some((g) => g.accounts.some((a) => a.id !== except && a.name.trim().toLowerCase() === wanted))
  return taken ? 'Another account in this profile has that name' : null
}
