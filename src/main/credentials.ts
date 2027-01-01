// credentials.json (SPEC → Profiles → Secrets): the accounts' keys and variable values, in
// plain text in Gloss's data folder, never in settings.json (which may be pushed to git).
// Never synced, exported, sent to a phone or logged. No Electron imports.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const CREDENTIALS_FILE = 'credentials.json'

export type AccountSecrets = {
  /** apiKey and cloud accounts: the key. */
  key?: string
  /** env accounts: each variable's value. */
  variables?: Record<string, string>
}

type FileShape = { profiles?: Record<string, Record<string, AccountSecrets>> }

type Raw = Record<string, unknown>

function isObject(value: unknown): value is Raw {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Reads the file on every call: an agent setting up an account may write it while Gloss runs,
 * and it is only read when an agent starts.
 */
export class Credentials {
  readonly path: string

  constructor(dir: string) {
    this.path = join(dir, CREDENTIALS_FILE)
  }

  private read(): FileShape {
    let text: string
    try {
      text = readFileSync(this.path, 'utf8').replace(/^\uFEFF/, '')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {}
      throw err
    }
    let raw: unknown
    try {
      raw = JSON.parse(text)
    } catch {
      // Never echo the file's text: it holds secrets.
      throw new Error(`${CREDENTIALS_FILE} isn't valid JSON. Fix it in an editor.`)
    }
    if (!isObject(raw)) throw new Error(`${CREDENTIALS_FILE} must contain a JSON object.`)
    return raw as FileShape
  }

  private write(data: FileShape): void {
    mkdirSync(join(this.path, '..'), { recursive: true })
    const temp = `${this.path}.tmp`
    // Readable by the user's account only (POSIX; on Windows the profile folder's ACL does this).
    writeFileSync(temp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 })
    renameSync(temp, this.path)
  }

  get(profile: string, account: string): AccountSecrets {
    const entry = this.read().profiles?.[profile]?.[account]
    if (!isObject(entry)) return {}
    const out: AccountSecrets = {}
    if (typeof entry.key === 'string') out.key = entry.key
    if (isObject(entry.variables)) out.variables = Object.fromEntries(Object.entries(entry.variables).filter(([, v]) => typeof v === 'string')) as Record<string, string>
    return out
  }

  /** Merges `secrets` into the account's entry. */
  set(profile: string, account: string, secrets: AccountSecrets): void {
    const data = this.read()
    const profiles = (data.profiles ??= {})
    const accounts = (profiles[profile] ??= {})
    const current = accounts[account] ?? {}
    accounts[account] = {
      ...current,
      ...(secrets.key !== undefined ? { key: secrets.key } : {}),
      ...(secrets.variables ? { variables: { ...current.variables, ...secrets.variables } } : {})
    }
    this.write(data)
  }

  /** Forgets an account's secrets, or a whole profile's. */
  remove(profile: string, account?: string): void {
    const data = this.read()
    if (!data.profiles?.[profile]) return
    if (account === undefined) delete data.profiles[profile]
    else delete data.profiles[profile][account]
    this.write(data)
  }
}

/**
 * Takes secrets an agent (or a person) wrote into settings.json's profiles by mistake, moving
 * them into credentials.json: an account's `apiKey` (or `key`, `token`) becomes its key, and an
 * `env` object becomes its variables (names stay in settings, values move). Changes `raw` in
 * place and returns a warning naming the accounts, or null when there was nothing to move.
 */
export function takeSecrets(raw: Raw, credentials: Pick<Credentials, 'set'>): string | null {
  if (!Array.isArray(raw.profiles)) return null
  const moved: string[] = []
  for (const profile of raw.profiles) {
    if (!isObject(profile) || typeof profile.id !== 'string' || !isObject(profile.agents)) continue
    for (const entry of Object.values(profile.agents)) {
      if (!isObject(entry) || !Array.isArray(entry.accounts)) continue
      for (const account of entry.accounts) {
        if (!isObject(account) || typeof account.id !== 'string') continue
        const secrets: AccountSecrets = {}
        for (const field of ['apiKey', 'key', 'token']) {
          if (typeof account[field] === 'string') secrets.key = account[field] as string
        }
        const env = account.env
        if (isObject(env) && Object.values(env).every((v) => typeof v === 'string')) secrets.variables = env as Record<string, string>
        if (secrets.key === undefined && !secrets.variables) continue
        credentials.set(profile.id, account.id, secrets)
        for (const field of ['apiKey', 'key', 'token']) if (typeof account[field] === 'string') delete account[field]
        if (secrets.variables) {
          delete account.env
          const names = Array.isArray(account.variables) ? account.variables.filter((v): v is string => typeof v === 'string') : []
          for (const name of Object.keys(secrets.variables)) if (!names.some((n) => n.toUpperCase() === name.toUpperCase())) names.push(name)
          account.variables = names
        }
        moved.push(`${profile.id}/${account.id}`)
      }
    }
  }
  return moved.length
    ? `Moved secrets for ${moved.join(', ')} from settings.json to ${CREDENTIALS_FILE}. They may still be in settings.json's git history.`
    : null
}
