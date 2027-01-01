import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { CurrentProfile, initialProfiles } from './profileSetup'
import { profilesError } from '../shared/profiles'

const names: Record<string, string> = { claude: 'Claude Code', codex: 'Codex', opencode: 'OpenCode', 'custom:lab': 'Lab' }
const agentName = (id: string): string => names[id] ?? id

describe('initialProfiles', () => {
  it('gives a new install an empty Default', () => {
    expect(initialProfiles({ upgraded: false, usedAgents: [], defaultAgent: 'claude', agentName })).toEqual([{ id: 'default', name: 'Default', color: '#8a867d', agents: {} }])
  })

  it('adopts every agent an upgraded install could run, with their own folders', () => {
    const profiles = initialProfiles({ upgraded: true, usedAgents: ['codex', 'custom:old', 'gone agent'], customAgents: ['custom:lab'], defaultAgent: 'claude', agentName })
    expect(profilesError(profiles)).toBeNull()
    const agents = profiles[0].agents
    expect(Object.keys(agents)).toEqual(['claude', 'codex', 'antigravity', 'opencode', 'custom:lab', 'custom:old'])
    expect(agents.claude).toEqual({ active: 'claude', accounts: [{ id: 'claude', name: 'Claude Code', kind: 'subscription', native: true }] })
    expect(agents.opencode.accounts[0]).toEqual({ id: 'opencode', name: 'OpenCode', kind: 'env', variables: [] })
    expect(agents['custom:lab'].accounts[0].id).toBe('lab')
  })
})

describe('CurrentProfile', () => {
  it('remembers the profile and falls back to the first', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gloss-profile-'))
    const profiles = [{ id: 'default', name: 'Default', color: '#8a867d', agents: {} }, { id: 'work', name: 'Work', color: '#4f8ef7', agents: {} }]
    expect(new CurrentProfile(dir).get(profiles)?.id).toBe('default')
    new CurrentProfile(dir).set('work')
    expect(new CurrentProfile(dir).get(profiles)?.id).toBe('work')
    expect(new CurrentProfile(dir).get(profiles.slice(0, 1))?.id).toBe('default')
  })
})
