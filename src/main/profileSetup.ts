// The first profiles, and which one the main window is in (SPEC → Profiles). No Electron imports.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { accountKinds, BUILT_IN_AGENTS, DEFAULT_PROFILE_COLOR, DEFAULT_PROFILE_ID, isAgentId, type Account, type Profile } from '../shared/profiles'

/**
 * The profiles Gloss writes into settings.json the first time a version with profiles starts.
 * A new install gets an empty Default. An upgraded one (it has sessions or projects) gets a
 * Default that adopts, silently, every agent it could run: an account named after the agent,
 * using the agent's own login and history folder, so old sessions resume as before.
 */
export function initialProfiles(opts: { upgraded: boolean; usedAgents: string[]; customAgents?: string[]; defaultAgent: string; agentName(id: string): string }): Profile[] {
  const agents: Profile['agents'] = {}
  if (opts.upgraded) {
    // Every agent it could run before, so nothing that worked stops working.
    for (const agent of new Set([...BUILT_IN_AGENTS, ...(opts.customAgents ?? []), opts.defaultAgent, ...opts.usedAgents])) {
      if (!isAgentId(agent)) continue
      const kind = accountKinds(agent).includes('subscription') ? 'subscription' : 'env'
      // Named after the agent, and unique in the profile like every account id.
      const id = agent.replace(/^custom:/, '')
      const account: Account = kind === 'subscription'
        ? { id, name: opts.agentName(agent), kind, native: true }
        : { id, name: opts.agentName(agent), kind, variables: [] }
      agents[agent] = { active: account.id, accounts: [account] }
    }
  }
  return [{ id: DEFAULT_PROFILE_ID, name: 'Default', color: DEFAULT_PROFILE_COLOR, agents }]
}

const STATE_FILE = 'profile.json'

/** The main window's profile, kept in Gloss's data folder: it belongs to this computer, not to the synced settings. */
export class CurrentProfile {
  private readonly path: string
  private id: string

  constructor(dir: string) {
    this.path = join(dir, STATE_FILE)
    let id = DEFAULT_PROFILE_ID
    try {
      const raw = JSON.parse(readFileSync(this.path, 'utf8')) as { current?: unknown }
      if (typeof raw.current === 'string') id = raw.current
    } catch {
      // Not written yet, or unreadable: Default.
    }
    this.id = id
  }

  /** The current profile among `profiles`: the saved one, else the first. */
  get(profiles: readonly Profile[]): Profile | undefined {
    return profiles.find((p) => p.id === this.id) ?? profiles[0]
  }

  set(id: string): void {
    this.id = id
    mkdirSync(join(this.path, '..'), { recursive: true })
    writeFileSync(this.path, JSON.stringify({ current: id }) + '\n')
  }
}
