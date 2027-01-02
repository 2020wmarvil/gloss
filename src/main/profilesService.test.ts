import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { SettingsPatch, SettingsState } from '../shared/ipc'
import type { Profile } from '../shared/profiles'
import { Accounts } from './accounts'
import { Credentials } from './credentials'
import { CurrentProfile } from './profileSetup'
import { parseDraft, ProfilesService } from './profilesService'

const temp = (): string => mkdtempSync(join(tmpdir(), 'gloss-profiles-'))

function setup(profiles: Profile[]) {
  const dataDir = temp()
  let state = { global: { profiles }, projects: {} } as unknown as SettingsState
  const settings = {
    state: () => state,
    update: (patch: SettingsPatch) => {
      state = { ...state, global: { ...state.global, ...(patch.global ?? {}) } } as SettingsState
      return state
    }
  }
  const credentials = new Credentials(dataDir)
  const current = new CurrentProfile(dataDir)
  const changed = vi.fn()
  const forgetProfile = vi.fn()
  const service = new ProfilesService({ dataDir, settings, credentials, accounts: new Accounts({ dataDir, home: temp(), env: {} }), current, env: {}, changed, forgetProfile })
  return { dataDir, service, credentials, current, changed, forgetProfile, settings }
}

const base = (): Profile[] => [
  { id: 'default', name: 'Default', color: '#8a867d', agents: { claude: { active: 'claude', accounts: [{ id: 'claude', name: 'Claude Code', kind: 'subscription', native: true }] } } }
]

describe('ProfilesService', () => {
  it('creates, renames and deletes profiles', async () => {
    const { service, dataDir, forgetProfile } = setup(base())
    const id = service.create('Work', '#4f8ef7')
    expect(id).toBe('work')
    expect(() => service.create('work', '#000000')).toThrow(/another profile/i)
    service.rename(id, 'Clinic')
    expect(service.state().profiles.map((p) => p.name)).toEqual(['Default', 'Clinic'])
    mkdirSync(join(dataDir, 'profiles', id, 'claude'), { recursive: true })
    await service.delete(id)
    expect(forgetProfile).toHaveBeenCalledWith(id)
    expect(existsSync(join(dataDir, 'profiles', id))).toBe(false)
    await expect(service.delete('default')).rejects.toThrow(/only profile/)
  })

  it('keeps a phone on its own profile', () => {
    const { service, current } = setup(base())
    const id = service.create('Work', '#4f8ef7')
    service.switchTo(id, 'phone-1')
    expect(service.state().current).toBe('default')
    expect(service.state('phone-1').current).toBe(id)
    expect(service.state('phone-2').current).toBe('default')
    service.switchTo(id)
    expect(current.get(service.state().profiles)?.id).toBe(id)
  })

  it('stores account keys in credentials.json, never in settings', () => {
    const { service, credentials, settings } = setup(base())
    service.saveAccount('default', 'claude', parseDraft({ account: { id: 'console', name: 'Console', kind: 'apiKey' }, key: 'sk-ant-1' }))
    expect(JSON.stringify(settings.state())).not.toContain('sk-ant-1')
    expect(credentials.get('default', 'console').key).toBe('sk-ant-1')
    expect(service.state().status['default/console']).toEqual({ hasKey: true })
    // Editing without a key keeps the stored one.
    service.saveAccount('default', 'claude', parseDraft({ account: { id: 'console', name: 'Console 2', kind: 'apiKey' } }))
    expect(credentials.get('default', 'console').key).toBe('sk-ant-1')
    expect(() => service.saveAccount('default', 'claude', parseDraft({ account: { id: 'x', name: 'console 2', kind: 'apiKey' } }))).toThrow()
    service.setActive('default', 'claude', 'console')
    expect(service.state().profiles[0].agents.claude.active).toBe('console')
    service.removeAccount('default', 'claude', 'console')
    expect(service.state().profiles[0].agents.claude.active).toBe('claude')
    expect(credentials.get('default', 'console')).toEqual({})
  })

  it('hides secret variable values from the edit dialog', () => {
    const { service } = setup(base())
    service.saveAccount('default', 'claude', parseDraft({ account: { id: 'proxy', name: 'Proxy', kind: 'env' }, variables: { ANTHROPIC_BASE_URL: 'http://x', API_TOKEN: 't' } }))
    expect(service.secrets('default', 'proxy')).toEqual({ hasKey: false, variables: { ANTHROPIC_BASE_URL: 'http://x', API_TOKEN: null } })
    // null keeps a stored value.
    service.saveAccount('default', 'claude', parseDraft({ account: { id: 'proxy', name: 'Proxy', kind: 'env' }, variables: { ANTHROPIC_BASE_URL: 'http://y', API_TOKEN: null } }))
    expect(service.secrets('default', 'proxy').variables.ANTHROPIC_BASE_URL).toBe('http://y')
    expect(service.state().profiles[0].agents.claude.accounts.find((a) => a.id === 'proxy')?.variables).toEqual(['ANTHROPIC_BASE_URL', 'API_TOKEN'])
  })

  it('reads a subscription login from its folder and signs it out', () => {
    const { service } = setup(base())
    const id = service.create('Work', '#4f8ef7')
    const env = service.loginEnv(id, 'claude', 'max')
    const home = env.CLAUDE_CONFIG_DIR
    expect(home).toBeTruthy()
    expect(service.accountStatus(id, 'claude', 'max')).toEqual({ signedIn: false })
    writeFileSync(join(home, '.credentials.json'), JSON.stringify({ claudeAiOauth: { subscriptionType: 'max' } }))
    writeFileSync(join(home, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'a@example.com' } }))
    expect(service.accountStatus(id, 'claude', 'max')).toEqual({ signedIn: true, who: 'a@example.com · Max' })
    service.saveAccount(id, 'claude', parseDraft({ account: { id: 'max', name: 'Max', kind: 'subscription' } }))
    service.signOut(id, 'claude', 'max')
    expect(service.accountStatus(id, 'claude', 'max')).toEqual({ signedIn: false })
  })

  it('writes the status file without secrets', () => {
    const { service, dataDir } = setup(base())
    service.saveAccount('default', 'claude', parseDraft({ account: { id: 'console', name: 'Console', kind: 'apiKey' }, key: 'sk-ant-1' }))
    const text = readFileSync(join(dataDir, 'runtime', 'profiles.json'), 'utf8')
    expect(text).toContain('"hasKey": true')
    expect(text).not.toContain('sk-ant-1')
  })

  it('rejects malformed drafts', () => {
    expect(() => parseDraft(null)).toThrow()
    expect(() => parseDraft({ account: { id: 'a', name: 'A', kind: 'apiKey' }, key: 3 })).toThrow()
    expect(() => parseDraft({ account: { id: 'a', name: 'A', kind: 'env' }, variables: { A: 1 } })).toThrow()
  })
})
