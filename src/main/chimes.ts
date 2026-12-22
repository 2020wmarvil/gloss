// Imported chime sounds (SPEC → Notifications): copies kept in Gloss's data folder, so the
// chime survives the original being moved or deleted. The setting stores a file name here.
// No Electron imports, so it can be tested against a temp folder.

import { copyFile, mkdir, readdir, readFile, stat } from 'node:fs/promises'
import { basename, extname, join, parse } from 'node:path'
import { AUDIO_EXTENSIONS } from '../shared/settings'

/** A chime longer than this is a song, not a chime; it isn't imported or played. */
export const MAX_CHIME_BYTES = 10 * 1024 * 1024

function isAudio(name: string): boolean {
  return (AUDIO_EXTENSIONS as readonly string[]).includes(extname(name).slice(1).toLowerCase())
}

/** The imported sounds' file names, sorted; none if the folder doesn't exist yet. */
export async function listChimes(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true })
    return entries.filter((e) => e.isFile() && isAudio(e.name)).map((e) => e.name).sort((a, b) => a.localeCompare(b))
  } catch {
    return []
  }
}

/**
 * Copies `source` into `dir` and returns its name there, adding " (2)", " (3)"... when the
 * name is taken. Rejects files that aren't audio or are too large.
 */
export async function importChime(dir: string, source: string): Promise<string> {
  if (!isAudio(source)) throw new Error('Choose an audio file (MP3, WAV, OGG, M4A, FLAC and the like).')
  if ((await stat(source)).size > MAX_CHIME_BYTES) throw new Error('That file is over 10 MB. Choose a shorter sound.')
  await mkdir(dir, { recursive: true })
  const taken = new Set((await readdir(dir)).map((n) => n.toLowerCase()))
  const { name, ext } = parse(basename(source))
  let file = `${name}${ext}`
  for (let n = 2; taken.has(file.toLowerCase()); n++) file = `${name} (${n})${ext}`
  await copyFile(source, join(dir, file))
  return file
}

/**
 * The bytes of the imported sound named `name`, or null (none set, missing, not audio or too
 * large). Only a bare file name inside `dir` is read, so a hand-edited setting can't reach elsewhere.
 */
export async function readChime(dir: string, name: string | undefined): Promise<Uint8Array | null> {
  const file = name?.trim()
  if (!file || basename(file) !== file || file === '.' || file === '..' || !isAudio(file)) return null
  try {
    const path = join(dir, file)
    if ((await stat(path)).size > MAX_CHIME_BYTES) return null
    return new Uint8Array(await readFile(path))
  } catch {
    return null
  }
}
