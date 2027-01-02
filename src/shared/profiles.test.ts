import { describe, expect, it } from 'vitest'
import { activeAccount, profileMcpServers, profilePlugins, profileSecondBrain, profilesError, type Profile } from './profiles'
import type { McpServer } from './mcp'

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
    expect(profilesError(p)).toMatch(/kind must be one of cloud, env/)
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

  it('takes each agent\'s own clouds', () => {
    const withCodex = (account: Record<string, unknown>): ReturnType<typeof base> => {
      const p = base()
      p[0].agents.codex = { active: 'x', accounts: [{ id: 'x', name: 'Cloud', kind: 'cloud', ...account } as never] }
      return p
    }
    expect(profilesError(withCodex({ provider: 'azure', resource: 'acme', deployment: 'gpt' }))).toBeNull()
    expect(profilesError(withCodex({ provider: 'vertex', project: 'p', region: 'global' }))).toBeNull()
    expect(profilesError(withCodex({ provider: 'foundry', resource: 'acme' }))).toMatch(/bedrock, vertex or azure/)
    expect(profilesError(withCodex({ provider: 'azure', resource: 'acme' }))).toMatch(/deployment/)
    expect(profilesError(withCodex({ provider: 'azure', resource: 'http://acme', deployment: 'd' }))).toMatch(/https/)
    const claude = base()
    claude[0].agents.claude.accounts[2] = { id: 'az', name: 'Azure', kind: 'cloud', provider: 'azure', resource: 'acme', deployment: 'd' }
    expect(profilesError(claude)).toMatch(/bedrock, vertex or foundry/)
  })

  it('takes Antigravity\'s and OpenCode\'s clouds, with models for Antigravity and OpenCode\'s Azure', () => {
    const withAgent = (agent: string, account: Record<string, unknown>): ReturnType<typeof base> => {
      const p = base()
      p[0].agents[agent] = { active: 'x', accounts: [{ id: 'x', name: 'Cloud', kind: 'cloud', ...account } as never] }
      return p
    }
    expect(profilesError(withAgent('antigravity', { provider: 'bedrock', region: 'us-east-1', models: ['zai.glm-5'] }))).toBeNull()
    expect(profilesError(withAgent('antigravity', { provider: 'bedrock', region: 'us-east-1' }))).toMatch(/at least one model/)
    expect(profilesError(withAgent('antigravity', { provider: 'bedrock', region: 'us-east-1', awsProfile: 'dev', models: ['m'] }))).toMatch(/API key, not an AWS profile/)
    expect(profilesError(withAgent('antigravity', { provider: 'azure', resource: 'acme', models: ['d'] }))).toBeNull()
    expect(profilesError(withAgent('antigravity', { provider: 'azure', resource: 'acme', deployment: 'd', models: ['d'] }))).toMatch(/deployment is only/)
    expect(profilesError(withAgent('antigravity', { provider: 'gateway', url: 'https://gw.example.com', models: ['m'] }))).toBeNull()
    expect(profilesError(withAgent('antigravity', { provider: 'gateway', url: 'http://127.0.0.1:4000', models: ['m'] }))).toBeNull()
    expect(profilesError(withAgent('antigravity', { provider: 'gateway', url: 'http://gw.example.com', models: ['m'] }))).toMatch(/https/)
    expect(profilesError(withAgent('antigravity', { provider: 'vertex', project: 'p', region: 'global', models: ['m'] }))).toMatch(/bedrock, azure or gateway/)
    expect(profilesError(withAgent('antigravity', { provider: 'gateway', url: 'https://gw', models: ['a b'] }))).toMatch(/model ids/)
    expect(profilesError(withAgent('opencode', { provider: 'vertex', project: 'p', region: 'global' }))).toBeNull()
    expect(profilesError(withAgent('opencode', { provider: 'bedrock', region: 'us-east-1', models: ['zai.glm-5'] }))).toMatch(/models are only/)
    expect(profilesError(withAgent('opencode', { provider: 'azure', resource: 'acme', models: ['deepseek-v3.2'] }))).toBeNull()
    expect(profilesError(withAgent('opencode', { provider: 'azure', resource: 'acme' }))).toMatch(/at least one deployment/)
    expect(profilesError(withAgent('opencode', { provider: 'azure', resource: 'acme', models: ['deepseek-v3.2', 'deepseek-v3.2'] }))).toMatch(/listed twice/)
    expect(profilesError(withAgent('opencode', { provider: 'gateway', url: 'https://gw', models: ['m'] }))).toMatch(/bedrock, vertex or azure/)
    expect(profilesError(withAgent('codex', { provider: 'bedrock', region: 'us-east-1', models: ['m'] }))).toMatch(/models are only/)
  })
})

describe('activeAccount', () => {
  it('finds the active account', () => {
    expect(activeAccount(base()[0], 'claude')?.name).toBe('Claude Code')
    expect(activeAccount(base()[0], 'codex')).toBeUndefined()
  })
})

describe('per-profile settings', () => {
  const global: McpServer[] = [{ name: 'docs', command: 'docs-mcp', args: [], env: [] }]
  const work: Profile = { id: 'work', name: 'Work', color: '#4f8ef7', agents: {} }

  it('falls back to the top-level settings only for Default', () => {
    const def = base()[0]
    expect(profileMcpServers(def, global)).toBe(global)
    expect(profilePlugins(def)).toBeNull()
    expect(profileSecondBrain(def, 'C:/vault')).toBe('C:/vault')
    expect(profileMcpServers(work, global)).toEqual([])
    expect(profilePlugins(work)).toEqual([])
    expect(profileSecondBrain(work, 'C:/vault')).toBe('')
  })

  it("uses a profile's own lists when it has them, Default's included", () => {
    const def = { ...base()[0], mcpServers: [], plugins: ['a'], secondBrain: 'D:/mine' }
    expect(profileMcpServers(def, global)).toEqual([])
    expect(profilePlugins(def)).toEqual(['a'])
    expect(profileSecondBrain(def, 'C:/vault')).toBe('D:/mine')
    expect(profileMcpServers({ ...work, mcpServers: global }, [])).toBe(global)
  })

  it('validates them', () => {
    expect(profilesError([{ ...base()[0], plugins: [3 as unknown as string] }])).toMatch(/plugins must be/)
    expect(profilesError([{ ...base()[0], secondBrain: 4 as unknown as string }])).toMatch(/secondBrain/)
    expect(profilesError([{ ...base()[0], mcpServers: [{ name: '' } as McpServer] }])).not.toBeNull()
  })
})
