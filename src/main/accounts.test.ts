import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Accounts, azureCodexConfig, azureGatewayUrl, azureOpenCodeBase, mergeOpenCodeConfig, openCodeCloudConfig, withAccountEnv } from './accounts'
import type { Account, Profile } from '../shared/profiles'

const temp = (): string => mkdtempSync(join(tmpdir(), 'gloss-accounts-'))

const work = (): Profile => ({
  id: 'work', name: 'Work', color: '#4f8ef7',
  agents: {
    claude: { active: 'a', accounts: [
      { id: 'a', name: 'Work Max', kind: 'subscription' },
      { id: 'b', name: 'Console', kind: 'apiKey' },
      { id: 'bedrock', name: 'Bedrock', kind: 'cloud', provider: 'bedrock', region: 'us-east-1', awsProfile: 'clinic' },
      { id: 'token', name: 'Bedrock key', kind: 'cloud', provider: 'bedrock', region: 'us-west-2' },
      { id: 'proxy', name: 'Proxy', kind: 'env', variables: ['ANTHROPIC_BASE_URL', 'MISSING'] }
    ] },
    codex: { active: 'c', accounts: [{ id: 'c', name: 'Plus', kind: 'subscription' }] },
    opencode: { active: 'o', accounts: [{ id: 'o', name: 'Local', kind: 'env', variables: ['OLLAMA_HOST'] }] }
  }
})
const acct = (p: Profile, agent: string, id: string): Account => p.agents[agent].accounts.find((a) => a.id === id)!

describe('Accounts', () => {
  it('links every account folder to the profile\'s history', () => {
    const data = temp()
    const accounts = new Accounts({ dataDir: data, home: temp(), env: {} })
    const p = work()
    accounts.prepare(p, 'claude', acct(p, 'claude', 'a'))
    accounts.prepare(p, 'claude', acct(p, 'claude', 'b'))
    const a = accounts.accountHome(p, 'claude', acct(p, 'claude', 'a'))!
    const b = accounts.accountHome(p, 'claude', acct(p, 'claude', 'b'))!
    expect(a).toBe(join(data, 'profiles', 'work', 'claude', 'accounts', 'a'))
    mkdirSync(join(a, 'projects', 'C--proj'))
    writeFileSync(join(a, 'projects', 'C--proj', 's.jsonl'), 'hello')
    expect(readFileSync(join(b, 'projects', 'C--proj', 's.jsonl'), 'utf8')).toBe('hello')
    expect(existsSync(join(data, 'profiles', 'work', 'claude', 'shared', 'projects', 'C--proj', 's.jsonl'))).toBe(true)
    // Preparing again keeps the links.
    accounts.prepare(p, 'claude', acct(p, 'claude', 'a'))
    expect(readFileSync(join(a, 'projects', 'C--proj', 's.jsonl'), 'utf8')).toBe('hello')
  })

  it('uses the agent\'s own folder as the history of the profile with its native account', () => {
    const home = temp()
    const accounts = new Accounts({ dataDir: temp(), home, env: {} })
    const p = work()
    p.agents.claude.accounts.push({ id: 'old', name: 'Claude Code', kind: 'subscription', native: true })
    const native = acct(p, 'claude', 'old')
    expect(accounts.accountHome(p, 'claude', native)).toBe(join(home, '.claude'))
    expect(accounts.sharedHome(p, 'claude')).toBe(join(home, '.claude'))
    mkdirSync(join(home, '.claude'), { recursive: true })
    writeFileSync(join(home, '.claude', 'CLAUDE.md'), 'be brief')
    accounts.prepare(p, 'claude', acct(p, 'claude', 'a'))
    const a = accounts.accountHome(p, 'claude', acct(p, 'claude', 'a'))!
    expect(readFileSync(join(a, 'CLAUDE.md'), 'utf8')).toBe('be brief')
    expect(existsSync(join(home, '.claude', 'projects'))).toBe(true)
    expect(accounts.environment(p, 'claude', native, {})).toEqual({ set: {}, unset: [] })
  })

  it('builds each kind\'s environment', () => {
    const data = temp()
    const accounts = new Accounts({ dataDir: data, home: temp(), env: { MY_KEY: 'from-env' } })
    const p = work()
    const sub = accounts.environment(p, 'claude', acct(p, 'claude', 'a'), {})
    expect(sub.set).toEqual({ CLAUDE_CONFIG_DIR: join(data, 'profiles', 'work', 'claude', 'accounts', 'a') })
    expect(sub.unset).toContain('ANTHROPIC_API_KEY')

    expect(accounts.environment(p, 'claude', acct(p, 'claude', 'b'), { key: 'sk-ant' }).set.ANTHROPIC_API_KEY).toBe('sk-ant')
    expect(() => accounts.environment(p, 'claude', acct(p, 'claude', 'b'), {})).toThrow(/has no key/)
    acct(p, 'claude', 'b').keyEnv = 'MY_KEY'
    expect(accounts.environment(p, 'claude', acct(p, 'claude', 'b'), {}).set.ANTHROPIC_API_KEY).toBe('from-env')

    expect(accounts.environment(p, 'claude', acct(p, 'claude', 'bedrock'), {}).set).toMatchObject({ CLAUDE_CODE_USE_BEDROCK: '1', AWS_REGION: 'us-east-1', AWS_PROFILE: 'clinic' })
    expect(accounts.environment(p, 'claude', acct(p, 'claude', 'token'), { key: 'bt' }).set.AWS_BEARER_TOKEN_BEDROCK).toBe('bt')

    const proxy = accounts.environment(p, 'claude', acct(p, 'claude', 'proxy'), { variables: { ANTHROPIC_BASE_URL: 'http://proxy' } })
    expect(proxy.set.ANTHROPIC_BASE_URL).toBe('http://proxy')
    expect(proxy.set).not.toHaveProperty('MISSING')
    expect(proxy.unset).not.toContain('ANTHROPIC_BASE_URL')

    const codex = accounts.environment(p, 'codex', acct(p, 'codex', 'c'), {})
    expect(codex.set).toEqual({ CODEX_HOME: join(data, 'profiles', 'work', 'codex', 'accounts', 'c'), CODEX_SQLITE_HOME: join(data, 'profiles', 'work', 'codex', 'shared') })

    expect(accounts.environment(p, 'opencode', acct(p, 'opencode', 'o'), { variables: { OLLAMA_HOST: 'http://h' } })).toEqual({ set: { OLLAMA_HOST: 'http://h' }, unset: [] })
  })

  it('builds Codex cloud environments with codex-acp\'s MODEL_PROVIDER', () => {
    const accounts = new Accounts({ dataDir: temp(), home: temp(), env: {} })
    const p = work()
    p.agents.codex.accounts.push(
      { id: 'br', name: 'Bedrock', kind: 'cloud', provider: 'bedrock', region: 'us-east-1' },
      { id: 'brp', name: 'Bedrock SSO', kind: 'cloud', provider: 'bedrock', region: 'eu-west-1', awsProfile: 'dev' },
      { id: 'vx', name: 'Vertex', kind: 'cloud', provider: 'vertex', region: 'global', project: 'acme' },
      { id: 'az', name: 'Azure', kind: 'cloud', provider: 'azure', resource: 'acme-ai', deployment: 'gpt-prod' }
    )
    const br = accounts.environment(p, 'codex', acct(p, 'codex', 'br'), { key: 'bt' })
    expect(br.set).toMatchObject({ MODEL_PROVIDER: 'amazon-bedrock', AWS_REGION: 'us-east-1', AWS_BEARER_TOKEN_BEDROCK: 'bt' })
    expect(br.unset).toEqual(expect.arrayContaining(['OPENAI_API_KEY', 'GOOGLE_CLOUD_PROJECT', 'AZURE_OPENAI_API_KEY']))
    expect(() => accounts.environment(p, 'codex', acct(p, 'codex', 'br'), {})).toThrow(/has no key/)
    const brp = accounts.environment(p, 'codex', acct(p, 'codex', 'brp'), {}).set
    expect(brp).toMatchObject({ MODEL_PROVIDER: 'amazon-bedrock', AWS_PROFILE: 'dev' })
    expect(brp).not.toHaveProperty('AWS_BEARER_TOKEN_BEDROCK')
    expect(accounts.environment(p, 'codex', acct(p, 'codex', 'vx'), {}).set).toMatchObject({ MODEL_PROVIDER: 'gcp', GOOGLE_CLOUD_PROJECT: 'acme', GOOGLE_CLOUD_LOCATION: 'global' })
    const az = accounts.environment(p, 'codex', acct(p, 'codex', 'az'), { key: 'azk' })
    expect(az.set).toMatchObject({ MODEL_PROVIDER: 'azure', AZURE_OPENAI_API_KEY: 'azk' })
    expect(az.codexConfig).toEqual(azureCodexConfig('acme-ai', 'gpt-prod'))
    // A subscription account drops an inherited provider choice.
    expect(accounts.environment(p, 'codex', acct(p, 'codex', 'c'), {}).unset).toContain('MODEL_PROVIDER')
  })

  it('points Azure OpenAI at the resource\'s v1 endpoint', () => {
    expect(azureCodexConfig('acme-ai', 'gpt-prod')).toEqual({
      model: 'gpt-prod',
      model_providers: { azure: { name: 'Azure OpenAI', base_url: 'https://acme-ai.openai.azure.com/openai/v1', env_key: 'AZURE_OPENAI_API_KEY', wire_api: 'responses' } }
    })
    expect((azureCodexConfig('https://acme.services.ai.azure.com/', 'd').model_providers as { azure: { base_url: string } }).azure.base_url).toBe('https://acme.services.ai.azure.com/openai/v1')
    expect((azureCodexConfig('https://acme.openai.azure.com/openai/v1', 'd').model_providers as { azure: { base_url: string } }).azure.base_url).toBe('https://acme.openai.azure.com/openai/v1')
  })

  it('merges an account\'s Codex settings into CODEX_CONFIG', () => {
    const own = JSON.stringify({ hooks: { Stop: [] }, model_providers: { local: { base_url: 'http://l' } } })
    const env = withAccountEnv({ CODEX_CONFIG: own }, { set: { MODEL_PROVIDER: 'azure' }, unset: [], codexConfig: azureCodexConfig('r', 'd') })
    const merged = JSON.parse(env.CODEX_CONFIG!)
    expect(merged.hooks).toEqual({ Stop: [] })
    expect(merged.model).toBe('d')
    expect(Object.keys(merged.model_providers)).toEqual(['local', 'azure'])
    expect(JSON.parse(withAccountEnv({ CODEX_CONFIG: 'not json' }, { set: {}, unset: [], codexConfig: { model: 'd' } }).CODEX_CONFIG!)).toEqual({ model: 'd' })
    expect(withAccountEnv({ CODEX_CONFIG: own }, { set: {}, unset: [] }).CODEX_CONFIG).toBe(own)
  })

  it('points Antigravity\'s model gateway at the cloud\'s Chat Completions', () => {
    const accounts = new Accounts({ dataDir: temp(), home: temp(), env: {} })
    const p = work()
    p.agents.antigravity = { active: 'br', accounts: [
      { id: 'br', name: 'Bedrock', kind: 'cloud', provider: 'bedrock', region: 'us-east-1', models: ['zai.glm-5', 'deepseek.v3.2'] },
      { id: 'az', name: 'Azure', kind: 'cloud', provider: 'azure', resource: 'acme-ai', models: ['DeepSeek-V3.2'] },
      { id: 'gw', name: 'Gateway', kind: 'cloud', provider: 'gateway', url: 'https://llm.example.com/', models: ['glm'] },
      { id: 'env', name: 'Variables', kind: 'env' }
    ] }
    const br = accounts.environment(p, 'antigravity', acct(p, 'antigravity', 'br'), { key: 'bedrock-key' })
    expect(br.set).toEqual({
      AGY_LLM_GATEWAY_URL: 'https://bedrock-mantle.us-east-1.api.aws', AGY_LLM_GATEWAY_API_KEY: 'bedrock-key',
      AGY_LLM_GATEWAY_WIRE_PROTOCOL: 'openai', AGY_LLM_GATEWAY_MODELS: 'zai.glm-5,deepseek.v3.2',
      AGY_LLM_GATEWAY_TIER_FLASH_LITE: 'zai.glm-5', AGY_LLM_GATEWAY_TIER_FLASH: 'zai.glm-5', AGY_LLM_GATEWAY_TIER_PRO: 'zai.glm-5'
    })
    expect(br.unset).toContain('AGY_LLM_GATEWAY_HEADERS')
    expect(() => accounts.environment(p, 'antigravity', acct(p, 'antigravity', 'br'), {})).toThrow(/has no key/)
    expect(accounts.environment(p, 'antigravity', acct(p, 'antigravity', 'az'), { key: 'k' }).set).toMatchObject({
      AGY_LLM_GATEWAY_URL: 'https://acme-ai.openai.azure.com/openai', AGY_LLM_GATEWAY_HEADERS: 'api-key: k', AGY_LLM_GATEWAY_MODELS: 'DeepSeek-V3.2'
    })
    expect(accounts.environment(p, 'antigravity', acct(p, 'antigravity', 'gw'), { key: 'k' }).set.AGY_LLM_GATEWAY_URL).toBe('https://llm.example.com')
    // An env account keeps a gateway set in Gloss's own environment.
    expect(accounts.environment(p, 'antigravity', acct(p, 'antigravity', 'env'), {}).unset).toEqual([])
    expect(azureGatewayUrl('https://acme.services.ai.azure.com/openai/v1')).toBe('https://acme.services.ai.azure.com/openai')
  })

  it('builds OpenCode cloud environments and settings', () => {
    const accounts = new Accounts({ dataDir: temp(), home: temp(), env: {} })
    const p = work()
    p.agents.opencode.accounts.push(
      { id: 'br', name: 'Bedrock', kind: 'cloud', provider: 'bedrock', region: 'us-east-1' },
      { id: 'brp', name: 'Bedrock SSO', kind: 'cloud', provider: 'bedrock', region: 'us-west-2', awsProfile: 'dev' },
      { id: 'vx', name: 'Vertex', kind: 'cloud', provider: 'vertex', region: 'global', project: 'acme' },
      { id: 'az', name: 'Azure', kind: 'cloud', provider: 'azure', resource: 'acme-ai', models: ['deepseek-v3.2'] },
      { id: 'azu', name: 'Azure URL', kind: 'cloud', provider: 'azure', resource: 'https://acme.services.ai.azure.com', models: ['d'] }
    )
    const br = accounts.environment(p, 'opencode', acct(p, 'opencode', 'br'), { key: 'bt' })
    expect(br.set).toEqual({ AWS_REGION: 'us-east-1', AWS_BEARER_TOKEN_BEDROCK: 'bt' })
    expect(br.openCodeConfig).toEqual({ enabled_providers: ['amazon-bedrock'] })
    expect(br.unset).toEqual(expect.arrayContaining(['AWS_PROFILE', 'AZURE_API_KEY']))
    const brp = accounts.environment(p, 'opencode', acct(p, 'opencode', 'brp'), {})
    expect(brp.set).toEqual({ AWS_REGION: 'us-west-2', AWS_PROFILE: 'dev' })
    expect(brp.openCodeConfig).toEqual({ enabled_providers: ['amazon-bedrock'] })
    expect(accounts.environment(p, 'opencode', acct(p, 'opencode', 'vx'), {}).set).toEqual({ GOOGLE_CLOUD_PROJECT: 'acme', VERTEX_LOCATION: 'global' })
    const az = accounts.environment(p, 'opencode', acct(p, 'opencode', 'az'), { key: 'azk' })
    expect(az.set).toEqual({ AZURE_RESOURCE_NAME: 'acme-ai', AZURE_API_KEY: 'azk' })
    expect(az.openCodeConfig).toEqual({
      enabled_providers: ['azure'], model: 'azure/deepseek-v3.2', small_model: 'azure/deepseek-v3.2',
      provider: { azure: { options: { useCompletionUrls: true }, models: { 'deepseek-v3.2': {} } } }
    })
    const azu = accounts.environment(p, 'opencode', acct(p, 'opencode', 'azu'), { key: 'azk' })
    expect(azu.set).toEqual({ AZURE_API_KEY: 'azk' })
    expect(openCodeCloudConfig(acct(p, 'opencode', 'azu')).provider).toEqual({ azure: { options: { useCompletionUrls: true, baseURL: 'https://acme.services.ai.azure.com/openai/v1' }, models: { d: {} } } })
    expect(azureOpenCodeBase('https://acme.openai.azure.com/openai/v1/')).toBe('https://acme.openai.azure.com/openai')
    expect(azureOpenCodeBase('https://acme.openai.azure.com')).toBe('https://acme.openai.azure.com/openai')
  })

  it('merges OpenCode settings into the ones Gloss built', () => {
    const gloss = JSON.stringify({ instructions: ['/g.md'], skills: ['/s'], agents: { a: {} }, provider: { azure: { options: { headers: { x: '1' } } } } })
    const env = withAccountEnv({ OPENCODE_CONFIG_CONTENT: gloss }, { set: {}, unset: [], openCodeConfig: { enabled_providers: ['azure'], provider: { azure: { options: { useCompletionUrls: true } } } } })
    expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT!)).toEqual({
      instructions: ['/g.md'], skills: ['/s'], agents: { a: {} }, enabled_providers: ['azure'],
      provider: { azure: { options: { headers: { x: '1' }, useCompletionUrls: true } } }
    })
    // An env account's own OPENCODE_CONFIG_CONTENT is merged, not put in place of Gloss's.
    const own = withAccountEnv({ OPENCODE_CONFIG_CONTENT: gloss }, { set: { OPENCODE_CONFIG_CONTENT: JSON.stringify({ instructions: ['/mine.md'], model: 'x/y' }) }, unset: [] })
    expect(JSON.parse(own.OPENCODE_CONFIG_CONTENT!)).toMatchObject({ instructions: ['/g.md', '/mine.md'], skills: ['/s'], model: 'x/y' })
    expect(() => withAccountEnv({ OPENCODE_CONFIG_CONTENT: gloss }, { set: { OPENCODE_CONFIG_CONTENT: 'nope' }, unset: [] })).toThrow(/must be a JSON object/)
    expect(mergeOpenCodeConfig({ plugin: ['a'] }, { plugin: ['a', 'b'] })).toEqual({ plugin: ['a', 'b'] })
  })

  it('applies an account environment', () => {
    expect(withAccountEnv({ A: '1', ANTHROPIC_API_KEY: 'x' }, { set: { B: '2' }, unset: ['ANTHROPIC_API_KEY'] })).toEqual({ A: '1', B: '2' })
  })
})
