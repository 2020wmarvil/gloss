import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Credentials, takeSecrets } from './credentials'
import { SettingsFile } from './settings'
import { DEFAULT_CAPTURE_SHORTCUT, DEFAULT_EXTERNAL_EDITOR, type GlobalSettings } from '../shared/settings'

const dir = (): string => mkdtempSync(join(tmpdir(), 'gloss-credentials-'))

describe('Credentials', () => {
  it('stores, merges and removes secrets per profile and account', () => {
    const c = new Credentials(dir())
    expect(c.get('default', 'console')).toEqual({})
    c.set('default', 'console', { key: 'sk-1' })
    c.set('default', 'proxy', { variables: { A: '1' } })
    c.set('default', 'proxy', { variables: { B: '2' } })
    expect(c.get('default', 'console')).toEqual({ key: 'sk-1' })
    expect(c.get('default', 'proxy')).toEqual({ variables: { A: '1', B: '2' } })
    c.remove('default', 'console')
    expect(c.get('default', 'console')).toEqual({})
    c.remove('default')
    expect(c.get('default', 'proxy')).toEqual({})
  })

  it("doesn't echo an invalid file", () => {
    const d = dir()
    writeFileSync(join(d, 'credentials.json'), '{"profiles": sk-secret')
    expect(() => new Credentials(d).get('a', 'b')).toThrow(/isn't valid JSON\. Fix it in an editor\.$/)
  })
})

describe('takeSecrets', () => {
  it('moves keys and variable values out of settings', () => {
    const c = new Credentials(dir())
    const raw = {
      profiles: [{ id: 'default', agents: { claude: { accounts: [
        { id: 'console', name: 'Console', kind: 'apiKey', apiKey: 'sk-ant-1' },
        { id: 'proxy', name: 'Proxy', kind: 'env', variables: ['A'], env: { A: '1', TOKEN: 't' } },
        { id: 'max', name: 'Max', kind: 'subscription' }
      ] } } }]
    }
    expect(takeSecrets(raw, c)).toMatch(/default\/console, default\/proxy/)
    const accounts = raw.profiles[0].agents.claude.accounts as Record<string, unknown>[]
    expect(accounts[0]).toEqual({ id: 'console', name: 'Console', kind: 'apiKey' })
    expect(accounts[1]).toEqual({ id: 'proxy', name: 'Proxy', kind: 'env', variables: ['A', 'TOKEN'] })
    expect(c.get('default', 'console')).toEqual({ key: 'sk-ant-1' })
    expect(c.get('default', 'proxy')).toEqual({ variables: { A: '1', TOKEN: 't' } })
    expect(takeSecrets(raw, c)).toBeNull()
  })

  it('rewrites settings.json without them when it loads', () => {
    const d = dir()
    const c = new Credentials(d)
    const defaults = { defaultAgent: 'claude', theme: 'system', sessionOrder: 'created', turnEndSound: true, permissionMode: 'bypass', externalEditor: DEFAULT_EXTERNAL_EDITOR, mcpServers: [], captureShortcut: DEFAULT_CAPTURE_SHORTCUT } as GlobalSettings
    writeFileSync(join(d, 'settings.json'), JSON.stringify({ profiles: [{ id: 'default', name: 'Default', color: '#8a867d', agents: { claude: { active: 'k', accounts: [{ id: 'k', name: 'Key', kind: 'apiKey', apiKey: 'sk-ant-2' }] } } }] }))
    const file = new SettingsFile({ dir: d, defaults, takeSecrets: (raw) => takeSecrets(raw, c) })
    const state = file.load()
    expect(state.error).toMatch(/Moved secrets for default\/k/)
    expect(state.global.profiles?.[0].agents.claude.accounts[0]).toEqual({ id: 'k', name: 'Key', kind: 'apiKey' })
    expect(readFileSync(join(d, 'settings.json'), 'utf8')).not.toContain('sk-ant-2')
    expect(c.get('default', 'k')).toEqual({ key: 'sk-ant-2' })
  })
})
