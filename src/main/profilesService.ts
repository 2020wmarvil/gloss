// What the profile screens and the sidebar's profile menu do (SPEC → Profiles). Every change is
// a write to settings.json or credentials.json, so an agent can make the same changes by editing
// those files. No Electron imports.

import { existsSync, lstatSync, readdirSync, readFileSync, rmdirSync, rmSync, unlinkSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { SettingsPatch, SettingsState } from '../shared/ipc'
import {
  accountKinds, accountNameProblem, DEFAULT_PROFILE_COLOR, profilesError, SECRET_NAME, slugId,
  type Account, type AccountDraft, type AccountSecretsView, type AccountStatus, type Profile, type ProfilesState
} from '../shared/profiles'
import type { Accounts } from './accounts'
import type { Credentials } from './credentials'
import type { CurrentProfile } from './profileSetup'

export type ProfilesDeps = {
  dataDir: string
  settings: { state(): SettingsState; update(patch: SettingsPatch): SettingsState }
  credentials: Credentials
  accounts: Accounts
  current: CurrentProfile
  /** Gloss's own environment, for keys an account reads from a variable. */
  env?: NodeJS.ProcessEnv
  /** Drops a deleted profile's sessions and projects from Gloss's records. */
  forgetProfile?(id: string): Promise<void> | void
  /** Something about the profiles changed: windows and phones reload. */
  changed(): void
}

/** Checks an account draft from a window: its shape only (saveAccount checks the rest). */
export function parseDraft(value: unknown): AccountDraft {
  const bad = (): never => { throw new Error('Invalid account.') }
  if (!value || typeof value !== 'object') bad()
  const draft = value as Record<string, unknown>
  const account = draft.account as Record<string, unknown> | undefined
  if (!account || typeof account !== 'object' || typeof account.id !== 'string' || !account.id || typeof account.name !== 'string' || typeof account.kind !== 'string') bad()
  if (draft.key !== undefined && typeof draft.key !== 'string') bad()
  const variables = draft.variables
  if (variables !== undefined && (!variables || typeof variables !== 'object' || Object.values(variables).some((v) => v !== null && typeof v !== 'string'))) bad()
  return draft as AccountDraft
}

/** The file an agent reads to check an account it set up (SPEC → Profiles → Agent setup). */
export const STATUS_FILE = join('runtime', 'profiles.json')

export class ProfilesService {
  constructor(private readonly deps: ProfilesDeps) {}

  private list(): Profile[] {
    return this.deps.settings.state().global.profiles ?? []
  }

  private profile(id: string): Profile {
    const p = this.list().find((x) => x.id === id)
    if (!p) throw new Error('That profile no longer exists.')
    return p
  }

  /** Writes the whole list after checking it, so a bad change never reaches the file. */
  private write(profiles: Profile[]): void {
    const error = profilesError(profiles)
    if (error) throw new Error(error)
    this.deps.settings.update({ global: { profiles } })
    const after = this.deps.settings.state()
    if (after.error && JSON.stringify(after.global.profiles) !== JSON.stringify(profiles)) throw new Error(after.error)
    this.writeStatus()
    this.deps.changed()
  }

  private edit(id: string, change: (p: Profile) => Profile): void {
    this.write(this.list().map((p) => (p.id === id ? change(structuredClone(p)) : p)))
  }

  /** The profiles, with the current one (a phone's own when `phone` is given). */
  state(phone?: string): ProfilesState {
    const profiles = this.list()
    const status: Record<string, AccountStatus> = {}
    for (const p of profiles) for (const [agent, entry] of Object.entries(p.agents)) for (const a of entry.accounts) status[`${p.id}/${a.id}`] = this.status(p, agent, a)
    return { profiles, current: this.deps.current.get(profiles, phone)?.id ?? profiles[0]?.id ?? 'default', status, error: this.deps.settings.state().error }
  }

  /** Whether the account can be used, from its login files or stored key. Never reads a secret out. */
  status(profile: Profile, agent: string, account: Account): AccountStatus {
    if (account.kind === 'apiKey' || (account.kind === 'cloud' && (account.provider === 'foundry' || account.provider === 'azure' || account.provider === 'gateway' || (account.provider === 'bedrock' && !account.awsProfile)))) {
      const hasKey = account.keyEnv ? !!this.deps.env?.[account.keyEnv] : !!this.deps.credentials.get(profile.id, account.id).key
      return { hasKey }
    }
    if (account.kind !== 'subscription') return {}
    const home = this.deps.accounts.accountHome(profile, agent, account)
    if (!home) return { signedIn: null }
    return agent === 'codex' ? codexLogin(home) : claudeLogin(home, !!account.native && !this.deps.env?.CLAUDE_CONFIG_DIR)
  }

  /**
   * The variables a subscription account's sign-in runs with: its own config folder, made now
   * (the account may not be saved yet: the Add account dialog signs in first).
   */
  loginEnv(profileId: string, agent: string, accountId: string): Record<string, string> {
    const p = this.profile(profileId)
    const account: Account = p.agents[agent]?.accounts.find((a) => a.id === accountId) ?? { id: accountId, name: accountId, kind: 'subscription' }
    if (account.kind !== 'subscription') throw new Error('Only subscription accounts sign in.')
    this.deps.accounts.prepare(p, agent, account)
    return this.deps.accounts.environment(p, agent, account, {}).set
  }

  /** A subscription account's status by id, saved or not (the dialog checks its sign-in). */
  accountStatus(profileId: string, agent: string, accountId: string): AccountStatus {
    const p = this.profile(profileId)
    const account: Account = p.agents[agent]?.accounts.find((a) => a.id === accountId) ?? { id: accountId, name: accountId, kind: 'subscription' }
    return this.status(p, agent, account)
  }

  /** The desktop's profile, or a phone's own when `phone` is given. */
  switchTo(id: string, phone?: string): ProfilesState {
    this.profile(id)
    this.deps.current.set(id, phone)
    this.deps.changed()
    return this.state(phone)
  }

  /** The account every session of the agent in the profile uses from its next turn. */
  setActive(profileId: string, agent: string, accountId: string): ProfilesState {
    this.edit(profileId, (p) => {
      const entry = p.agents[agent]
      if (!entry?.accounts.some((a) => a.id === accountId)) throw new Error('That account no longer exists.')
      entry.active = accountId
      return p
    })
    return this.state()
  }

  /** A new, empty profile: no agents or accounts. Returns its id. */
  create(name: string, color: string): string {
    if (!name.trim()) throw new Error('Enter a name')
    const profiles = this.list()
    if (profiles.some((p) => p.name.trim().toLowerCase() === name.trim().toLowerCase())) throw new Error('Another profile has that name')
    const id = slugId(name, profiles.map((p) => p.id))
    this.write([...profiles, { id, name: name.trim(), color: color || DEFAULT_PROFILE_COLOR, agents: {} }])
    return id
  }

  rename(id: string, name: string): ProfilesState {
    if (!name.trim()) throw new Error('Enter a name')
    if (this.list().some((p) => p.id !== id && p.name.trim().toLowerCase() === name.trim().toLowerCase())) throw new Error('Another profile has that name')
    this.edit(id, (p) => ({ ...p, name: name.trim() }))
    return this.state()
  }

  recolor(id: string, color: string): ProfilesState {
    this.edit(id, (p) => ({ ...p, color }))
    return this.state()
  }

  /**
   * Deletes a profile: its accounts' logins and secrets, its folders, and its sessions and projects
   * in Gloss. An agent's own folder that a native account used is left alone. Not your only profile.
   */
  async delete(id: string): Promise<ProfilesState> {
    const profiles = this.list()
    this.profile(id)
    if (profiles.length < 2) throw new Error("You can't delete your only profile.")
    const rest = profiles.filter((p) => p.id !== id)
    this.write(rest)
    if (this.deps.current.get(profiles)?.id === id) this.deps.current.set(rest[0].id)
    this.deps.current.forget(id)
    // Its processes stop before their folders go.
    await this.deps.forgetProfile?.(id)
    this.deps.credentials.remove(id)
    removeTree(join(this.deps.dataDir, 'profiles', id))
    this.deps.changed()
    return this.state()
  }

  /** An id for a new account, before it's saved (its folder holds a sign-in made in the dialog). */
  newAccountId(profileId: string, name: string): string {
    const p = this.profile(profileId)
    const taken = Object.values(p.agents).flatMap((g) => g.accounts.map((a) => a.id))
    return slugId(name, taken, 'account')
  }

  /** The stored secrets as the edit dialog shows them. Desktop only: never over the phone bridge. */
  secrets(profileId: string, accountId: string): AccountSecretsView {
    const stored = this.deps.credentials.get(profileId, accountId)
    const variables: Record<string, string | null> = {}
    for (const [name, value] of Object.entries(stored.variables ?? {})) variables[name] = SECRET_NAME.test(name) ? null : value
    return { hasKey: !!stored.key, variables }
  }

  /**
   * Adds or edits an account (adding the agent to the profile if it's new there), storing its
   * secrets in credentials.json. A new agent's first account becomes its active one.
   */
  saveAccount(profileId: string, agent: string, draft: AccountDraft): ProfilesState {
    const p = this.profile(profileId)
    const account: Account = { ...draft.account, name: draft.account.name.trim() }
    const problem = accountNameProblem(p, account.name, account.id)
    if (problem) throw new Error(problem)
    if (!accountKinds(agent).includes(account.kind)) throw new Error(`This agent doesn't take ${account.kind} accounts.`)
    if (account.kind === 'env') account.variables = Object.keys(draft.variables ?? {}).filter((n) => n.trim())
    const clean = Object.fromEntries(Object.entries(account).filter(([, v]) => v !== undefined && v !== '')) as Account
    // Secrets first: a saved account that can't find its key would fail on its first turn.
    if (draft.key !== undefined || draft.variables) {
      const stored = this.deps.credentials.get(profileId, account.id)
      const variables = draft.variables
        ? Object.fromEntries(Object.entries(draft.variables).filter(([n]) => n.trim()).map(([n, v]) => [n, v ?? stored.variables?.[n] ?? '']))
        : undefined
      this.deps.credentials.remove(profileId, account.id)
      this.deps.credentials.set(profileId, account.id, { key: draft.key ?? stored.key, ...(variables ? { variables } : {}) })
    }
    this.edit(profileId, (q) => {
      const entry = q.agents[agent]
      if (!entry) q.agents[agent] = { active: clean.id, accounts: [clean] }
      else {
        const i = entry.accounts.findIndex((a) => a.id === clean.id)
        if (i < 0) entry.accounts.push(clean)
        else entry.accounts[i] = { ...clean, ...(entry.accounts[i].native ? { native: true } : {}) }
      }
      return q
    })
    return this.state()
  }

  /** Removes an account and its secrets and folder; the agent leaves the profile with its last account. */
  removeAccount(profileId: string, agent: string, accountId: string): ProfilesState {
    const p = this.profile(profileId)
    const account = p.agents[agent]?.accounts.find((a) => a.id === accountId)
    if (!account) throw new Error('That account no longer exists.')
    this.edit(profileId, (q) => {
      const entry = q.agents[agent]
      entry.accounts = entry.accounts.filter((a) => a.id !== accountId)
      if (entry.accounts.length === 0) delete q.agents[agent]
      else if (entry.active === accountId) entry.active = entry.accounts[0].id
      return q
    })
    this.deps.credentials.remove(profileId, accountId)
    if (!account.native) {
      const home = this.deps.accounts.accountHome(p, agent, account)
      if (home) removeTree(home)
    }
    return this.state()
  }

  /** Signs a subscription account out: deletes its login files (never an agent's own folder's). */
  signOut(profileId: string, agent: string, accountId: string): ProfilesState {
    const p = this.profile(profileId)
    const account = p.agents[agent]?.accounts.find((a) => a.id === accountId) ?? { id: accountId, name: accountId, kind: 'subscription' as const }
    if (account.native) throw new Error("This account uses the agent's own login. Sign out in the agent itself.")
    const home = this.deps.accounts.accountHome(p, agent, account)
    if (home) for (const file of agent === 'codex' ? ['auth.json'] : ['.credentials.json']) rmSync(join(home, file), { force: true })
    this.deps.changed()
    return this.state()
  }

  /** Writes the status file: each account's state and folder, for an agent checking its setup. */
  writeStatus(): void {
    try {
      const profiles = this.list()
      const out = profiles.map((p) => ({
        id: p.id, name: p.name,
        agents: Object.fromEntries(Object.entries(p.agents).map(([agent, entry]) => [agent, {
          active: entry.active,
          accounts: entry.accounts.map((a) => ({ id: a.id, name: a.name, kind: a.kind, ...this.status(p, agent, a), folder: this.deps.accounts.accountHome(p, agent, a) ?? null }))
        }]))
      }))
      const path = join(this.deps.dataDir, STATUS_FILE)
      mkdirSync(join(path, '..'), { recursive: true })
      writeFileSync(path, JSON.stringify({ updatedAt: new Date().toISOString(), profiles: out }, null, 2) + '\n')
    } catch (err) {
      console.warn('[gloss] could not write the profiles status file:', err instanceof Error ? err.message : String(err))
    }
  }
}

function homedirOf(claudeDir: string): string {
  return join(claudeDir, '..')
}

function readJson(path: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''))
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
  } catch {
    return null
  }
}

const PLANS: Record<string, string> = { max: 'Max', pro: 'Pro', team: 'Team', enterprise: 'Enterprise', plus: 'Plus', free: 'Free', business: 'Business' }
const plan = (value: unknown): string | undefined => typeof value === 'string' && value ? PLANS[value.toLowerCase()] ?? value : undefined
const joinWho = (...parts: (string | undefined)[]): string | undefined => parts.filter(Boolean).join(' · ') || undefined

/**
 * Claude Code's login: `.credentials.json` in its config folder (the macOS keychain instead on a
 * Mac, where Gloss can't tell), and the account in `.claude.json`, which sits in the config folder
 * when CLAUDE_CONFIG_DIR is set and in the home folder otherwise (the agent's own folder).
 */
function claudeLogin(home: string, ownFolder: boolean): AccountStatus {
  const credentials = readJson(join(home, '.credentials.json'))
  const oauth = credentials?.claudeAiOauth as Record<string, unknown> | undefined
  const config = readJson(ownFolder ? join(homedirOf(home), '.claude.json') : join(home, '.claude.json'))
  const account = config?.oauthAccount as Record<string, unknown> | undefined
  const email = typeof account?.emailAddress === 'string' ? account.emailAddress : undefined
  if (oauth) return { signedIn: true, who: joinWho(email, plan(oauth.subscriptionType)) }
  if (process.platform === 'darwin' && email) return { signedIn: null, who: email }
  return { signedIn: false }
}

/** Codex's login: `auth.json` in CODEX_HOME, whose ID token names the account and plan. */
function codexLogin(home: string): AccountStatus {
  const auth = readJson(join(home, 'auth.json'))
  if (!auth) return { signedIn: false }
  const token = (auth.tokens as Record<string, unknown> | undefined)?.id_token
  let who: string | undefined
  if (typeof token === 'string') {
    try {
      const claims = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')) as Record<string, unknown>
      const openai = claims['https://api.openai.com/auth'] as Record<string, unknown> | undefined
      who = joinWho(typeof claims.email === 'string' ? claims.email : undefined, plan(openai?.chatgpt_plan_type))
    } catch {
      // An unreadable token still means signed in.
    }
  }
  if (!who && typeof auth.OPENAI_API_KEY === 'string' && auth.OPENAI_API_KEY) who = 'API key'
  return { signedIn: true, who }
}

/**
 * Deletes a folder. Links inside it (the account folders' links to shared history, which may be
 * an agent's own folder) are removed without touching what they point at.
 */
export function removeTree(path: string): void {
  let stat
  try {
    stat = lstatSync(path)
  } catch {
    return
  }
  if (stat.isSymbolicLink()) {
    try {
      unlinkSync(path)
    } catch {
      rmdirSync(path)
    }
    return
  }
  if (!stat.isDirectory()) {
    rmSync(path, { force: true })
    return
  }
  for (const name of readdirSync(path)) removeTree(join(path, name))
  if (existsSync(path)) rmdirSync(path)
}
