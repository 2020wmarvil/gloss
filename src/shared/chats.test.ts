import { describe, expect, it } from 'vitest'
import { chatsFolder, ownVaultName } from './chats'

describe('chatsFolder', () => {
  it('is the chats folder next to settings.json', () => {
    expect(chatsFolder('C:\\Users\\me\\AppData\\Roaming\\Gloss\\settings.json')).toBe('C:\\Users\\me\\AppData\\Roaming\\Gloss\\chats')
    expect(chatsFolder('/home/me/.config/Gloss/settings.json')).toBe('/home/me/.config/Gloss/chats')
  })
})

describe('ownVaultName', () => {
  it('names a profile\'s own vault Chats, keeping an existing Second Brain folder', () => {
    expect(ownVaultName('default', () => false)).toBe('Chats')
    expect(ownVaultName(undefined, () => false)).toBe('Chats')
    expect(ownVaultName('work', () => false)).toBe('Chats (work)')
    expect(ownVaultName('default', (n) => n === 'Second Brain')).toBe('Second Brain')
    expect(ownVaultName('work', (n) => n === 'Second Brain')).toBe('Chats (work)')
    expect(ownVaultName('work', (n) => n === 'Second Brain (work)')).toBe('Second Brain (work)')
  })
})
