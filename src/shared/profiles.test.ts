import { describe, expect, it } from 'vitest'
import { activeAccount, profilesError, type Profile } from './profiles'

const base = (): Profile[] => [{
  id: 'default', name: 'Default', color: '#8a867d',
  agents: {
    claude: { active: 'claude', accounts: [
      { id: 'claude', name: 'Claude Code', kind: 'subscription', native: true },
      { id: 'console', name: 'Console', kind: 'apiKey' },
      { id: 'bedrock', name: 'Bedrock', kind: 'cloud', provider: 'bedrock', region: 'us-east-1', awsProfile: 'clinic' }
    ] },
    opencode: { active: 'local', accounts: [{ id: 'local', name: 'Local models', kind: 'env', variables: ['OLLAMA_HOST'] }] }
  }
}]

describe('profilesError', () => {
  it('accepts a valid list', () => {
    expect(profilesError(base())).toBeNull()
    expect(profilesError([{ id: 'default', name: 'Default', color: '#8a867d', agents: {} }])).toBeNull()
  })

  it('needs at least one profile and unique ids', () => {
    expect(profilesError([])).toMatch(/at least one/)
    expect(profilesError([...base(), { ...base()[0], agents: {} }])).toMatch(/used twice/)
  })

  it('refuses secrets in settings', () => {
    const p = base()
    Object.assign(p[0].agents.claude.accounts[1], { apiKey: 'sk-ant-x' })
    expect(profilesError(p)).toMatch(/credentials\.json/)
  })

  it('checks kinds per agent', () => {
    const p = base()
    p[0].agents.opencode.accounts[0].kind = 'apiKey'
    expect(profilesError(p)).toMatch(/kind must be one of env/)
  })

  it('needs an active account that exists, and unique names', () => {
    const p = base()
    p[0].agents.claude.active = 'nope'
    expect(profilesError(p)).toMatch(/active must name/)
    const q = base()
    q[0].agents.claude.accounts[1].name = 'bedrock'
    expect(profilesError(q)).toMatch(/two accounts are named/)
  })

  it('lets only one profile use an agent\'s own folder', () => {
    const p = base()
    p.push({ id: 'work', name: 'Work', color: '#4f8ef7', agents: { claude: { active: 'c', accounts: [{ id: 'c', name: 'Claude Code', kind: 'subscription', native: true }] } } })
    expect(profilesError(p)).toMatch(/only one profile/)
  })

  it('checks cloud fields', () => {
    const p = base()
    delete p[0].agents.claude.accounts[2].region
    expect(profilesError(p)).toMatch(/region/)
  })
})

describe('activeAccount', () => {
  it('finds the active account', () => {
    expect(activeAccount(base()[0], 'claude')?.name).toBe('Claude Code')
    expect(activeAccount(base()[0], 'codex')).toBeUndefined()
  })
})
