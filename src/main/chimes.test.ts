import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { importChime, listChimes, readChime } from './chimes'

let root: string
let dir: string
let source: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'gloss-chimes-'))
  dir = join(root, 'chimes')
  source = join(root, 'source')
  mkdirSync(source)
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

function sourceFile(name: string, bytes = [1, 2, 3]): string {
  const path = join(source, name)
  writeFileSync(path, Buffer.from(bytes))
  return path
}

describe('chimes', () => {
  it('lists nothing before anything is imported', async () => {
    expect(await listChimes(dir)).toEqual([])
  })

  it('copies an imported sound, so it outlives the original', async () => {
    const original = sourceFile('ding.mp3', [9, 8, 7])
    expect(await importChime(dir, original)).toBe('ding.mp3')
    rmSync(original)
    expect(await listChimes(dir)).toEqual(['ding.mp3'])
    expect(Array.from((await readChime(dir, 'ding.mp3'))!)).toEqual([9, 8, 7])
  })

  it('numbers a name that is taken instead of overwriting', async () => {
    expect(await importChime(dir, sourceFile('ding.mp3', [1]))).toBe('ding.mp3')
    expect(await importChime(dir, sourceFile('ding.mp3', [2]))).toBe('ding (2).mp3')
    expect(await importChime(dir, sourceFile('DING.mp3', [3]))).toBe('DING (3).mp3')
    expect(Array.from((await readChime(dir, 'ding.mp3'))!)).toEqual([1])
    expect(await listChimes(dir)).toEqual(['ding (2).mp3', 'DING (3).mp3', 'ding.mp3'])
  })

  it('refuses files that are not audio', async () => {
    await expect(importChime(dir, sourceFile('notes.txt'))).rejects.toThrow(/audio file/)
  })

  it('lists only audio files', async () => {
    await importChime(dir, sourceFile('a.wav'))
    writeFileSync(join(dir, 'readme.txt'), 'x')
    expect(await listChimes(dir)).toEqual(['a.wav'])
  })

  it('reads only bare audio file names inside the folder', async () => {
    await importChime(dir, sourceFile('a.mp3'))
    sourceFile('outside.mp3')
    expect(await readChime(dir, undefined)).toBeNull()
    expect(await readChime(dir, '')).toBeNull()
    expect(await readChime(dir, 'missing.mp3')).toBeNull()
    expect(await readChime(dir, '../source/outside.mp3')).toBeNull()
    expect(await readChime(dir, join(source, 'outside.mp3'))).toBeNull()
    expect(await readChime(dir, 'a.mp3')).not.toBeNull()
  })
})
