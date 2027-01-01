import { commandMatches, MAC } from './commandBindings'
import { COMMANDS, bindingFor, bindingProblem, defaultBinding, type Bindings } from '@shared/commands'
// The settings screen (docs/mocks/target.html#settings): a list of sections on the left,
// one section at a time on the right, each a card of rows with one control each.
import { useEffect, useState } from 'react'
import type { SettingsPatch, SettingsState, UpdateState } from '@shared/ipc'
import type { AgentInfo, Project } from '@shared/types'
import { DEFAULT_PROFILE_ID, profileMcpServers, profileSecondBrain, type Profile, type ProfilesState } from '@shared/profiles'
import { ProfilesSettings } from './ProfilesSettings'
import { folderName, sameFolder } from '@shared/paths'
import { forgetChime, playChime } from './chime'
import { SETTING_FIELDS, projectSettings, type ProjectSettings, type GlobalSettings, type SettingField } from '@shared/settings'
import { errorText } from './errors'
import { McpSettings } from './McpSettings'
import { OpenCodeSettings } from './OpenCodeSettings'
import { CustomAgentSettings } from './CustomAgentSettings'
import { Segmented, Select, Switch } from './Select'
import { EditorSetting } from './EditorSetting'
import { ShortcutSetting } from './ShortcutSetting'
import { PhoneSettings } from './PhoneSettings'
import { UpdateSettings } from './UpdateSettings'
import { ExternalLink, Folder, FolderOpen, Keyboard, Play, Server, SlidersVertical, Smartphone, Terminal, Users } from 'lucide-react'

export type SettingsSection = 'general' | 'profiles' | 'mcp' | 'agents' | 'phone' | 'project' | 'shortcuts'

/**
 * General's settings by group, in order, after the Gloss card (version and updates).
 * A visible setting in none of them lands in an untitled card after the groups.
 */
const GENERAL_GROUPS: readonly { title: string; keys: readonly string[] }[] = [
  { title: 'System', keys: ['closeToTray', 'startAtLogin', 'keepAwake'] },
  { title: 'Sessions', keys: ['permissionMode', 'sessionOrder', 'reviewWindow', 'autoContinueAtUsageLimit'] },
  { title: 'Files and folders', keys: ['externalEditor', 'projectsFolder', 'secondBrain'] },
  { title: 'Appearance', keys: ['theme', 'remoteImages'] },
  { title: 'Sound', keys: ['turnEndSound', 'chimeSound', 'chimeVolume'] }
]
/** Enum fields shown as a segmented control rather than a dropdown. */
const SEGMENTED = new Set(['theme'])

type Props = {
  state: SettingsState
  /** Gloss's own update; General shows it (SPEC → Shipping). */
  updates?: UpdateState | null
  /** The initially selected project folder, if any. */
  projectPath: string | null
  /** The section it opens on; General by default. */
  initialSection?: SettingsSection
  projects: Project[]
  onUpdate(patch: SettingsPatch): Promise<void>
  onOpenFile(): Promise<string | null>
  onClose(): void
  /** Settings > Profiles (SPEC → Profiles); null while the profiles load. */
  profiles?: ProfilesState | null
  onProfiles?(state: ProfilesState): void
  /** Profiles opens with the Add an agent menu open (first run). */
  addAgent?: boolean
  agents?: AgentInfo[]
}

/** What applies to the Chats project (SPEC → Chats): no version control or worktrees. */
const CHATS_FIELDS = new Set(['permissionMode', 'obsidianVault'])

export function SettingsScreen({ state, updates, projectPath, projects, onUpdate, onOpenFile, onClose, initialSection, profiles, onProfiles, addAgent, agents }: Props): React.JSX.Element {
  const [saveError, setSaveError] = useState<string | null>(null)
  const [openError, setOpenError] = useState<string | null>(null)

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (commandMatches(e, 'closeSettings')) onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  // A failed save is stale once the settings change (say, the file was fixed in an editor).
  useEffect(() => setSaveError(null), [state])

  async function update(patch: SettingsPatch): Promise<void> {
    setSaveError(null)
    try {
      await onUpdate(patch)
    } catch (err) {
      setSaveError(errorText(err))
    }
  }

  async function openFile(): Promise<void> {
    setOpenError(await onOpenFile())
  }

  const [section, setSection] = useState<SettingsSection>(initialSection ?? 'general')
  const [selectedProject, setSelectedProject] = useState(projectPath)
  const settingsProject = projects.find((p) => selectedProject !== null && sameFolder(p.path, selectedProject))
    ?? projects.find((p) => projectPath !== null && sameFolder(p.path, projectPath)) ?? projects[0]
  const settingsProjectPath = settingsProject?.path ?? null
  const projectFields = SETTING_FIELDS.filter((f) => f.scope === 'project' && !f.hidden)
  const [workspaceDetails, setWorkspaceDetails] = useState<string | null>(null)
  const versionControl = settingsProjectPath ? projectSettings(state.projects, settingsProjectPath).versionControl : undefined
  useEffect(() => {
    let active = true
    setWorkspaceDetails(null)
    if (settingsProjectPath && versionControl === 'perforce') void window.gloss.git.status(settingsProjectPath).then((status) => { if (active) setWorkspaceDetails(status ? `${status.branch}\n${status.tooltip ?? ''}` : null) }).catch((error: unknown) => { if (active) setWorkspaceDetails(errorText(error)) })
    return () => { active = false }
  }, [settingsProjectPath, versionControl])
  // The window's profile owns its MCP servers and Chats vault (SPEC → Profiles); Default's are the top-level ones.
  const profile = state.global.profiles?.find((p) => p.id === profiles?.current)
  const ownVault = !!profile && (profile.id !== DEFAULT_PROFILE_ID || profile.secondBrain !== undefined)
  const patchProfile = (values: Partial<Profile>): SettingsPatch =>
    ({ global: { profiles: (state.global.profiles ?? []).map((p) => (p.id === profile?.id ? { ...p, ...values } : p)) } })
  const globalFields = (keys?: readonly string[]): React.JSX.Element[] =>
    SETTING_FIELDS.filter((f) => f.scope === 'global' && !f.hidden && (!keys || keys.includes(f.key))).map((f) => (
      <Field
        key={f.key}
        field={f}
        value={f.key === 'secondBrain' && ownVault ? profileSecondBrain(profile, undefined) : state.global[f.key as keyof GlobalSettings]}
        onChange={(value) => void update(f.key === 'secondBrain' && ownVault ? patchProfile({ secondBrain: String(value) }) : { global: { [f.key]: value } })}
      />
    ))
  // A profile's MCP servers (SPEC → Profiles): Default's are the top-level list unless it has its own.
  const mcpSection = (p: Profile | undefined): React.JSX.Element => {
    const own = !!p && (p.id !== DEFAULT_PROFILE_ID || p.mcpServers !== undefined)
    return (
      <McpSettings key={p?.id ?? 'global'} servers={profileMcpServers(p, state.global.mcpServers)}
        hasLegacy={Object.values(state.projects).some((x) => (x.mcpServers?.length ?? 0) > 0)}
        onSave={async (mcpServers) => {
          await onUpdate(own && p
            ? { global: { profiles: (state.global.profiles ?? []).map((x) => (x.id === p.id ? { ...x, mcpServers } : x)) } }
            : { global: { mcpServers } })
        }} />
    )
  }
  const nav = (id: SettingsSection, icon: React.JSX.Element, label: string, path?: string): React.JSX.Element => (
    <button key={path ?? id} title={path} className={section === id && (!path || path === settingsProjectPath) ? 'settings-nav-item on' : 'settings-nav-item'}
      aria-current={section === id && (!path || path === settingsProjectPath) ? 'page' : undefined}
      onClick={() => { if (path) setSelectedProject(path); setSection(id) }}>
      {icon}
      <span>{label}</span>
    </button>
  )

  return (
    <main className="settings">
      <nav className="settings-nav" aria-label="Settings sections">
        <h1>Settings</h1>
        {nav('general', <SlidersVertical />, 'General')}
        {profiles && nav('profiles', <Users />, 'Profiles')}
        {nav('shortcuts', <Keyboard />, 'Keyboard shortcuts')}
        {!profiles && nav('mcp', <Server />, 'MCP servers')}
        {nav('agents', <Terminal />, 'Agents')}
        {nav('phone', <Smartphone />, 'Phone')}
        {projectFields.length > 0 && (
          <>
            <div className="settings-nav-group">Projects</div>
            {projects.length ? projects.map((p) => nav('project', <Folder />, p.name || folderName(p.path), p.path))
              : nav('project', <Folder />, 'Projects')}
          </>
        )}
      </nav>
      <div className="settings-body">
        <div className="settings-file">
          <span className="mono" title={state.path}>
            {state.path}
          </span>
          <button className="ghost sm" onClick={() => void openFile()}>
            <ExternalLink />
            Open in editor
          </button>
        </div>
        {openError && <p className="settings-problem">Couldn&apos;t open the file: {openError}</p>}
        {state.error && (
          <div className="settings-problem" role="alert">
            <p>
              <strong>settings.json has a problem.</strong> Gloss is using the last good settings until
              it&apos;s fixed.
            </p>
            <pre>{state.error}</pre>
          </div>
        )}
        {saveError && <p className="settings-problem">{saveError}</p>}

        {section === 'general' && (
          <section aria-labelledby="settings-general">
            <h2 id="settings-general">General</h2>
            {updates && <UpdateSettings state={updates} automatic={state.global.autoUpdate !== false}
              onAutomatic={(autoUpdate) => void update({ global: { autoUpdate } })} />}
            {GENERAL_GROUPS.map((g) => (
              <section key={g.title} aria-label={g.title}>
                <h3 className="settings-group-title">{g.title}</h3>
                <div className="settings-card">{globalFields(g.keys)}</div>
              </section>
            ))}
            {(() => {
              const grouped = new Set(GENERAL_GROUPS.flatMap((g) => g.keys))
              const rest = globalFields().filter((el) => !grouped.has(String(el.key)))
              return rest.length > 0 && <div className="settings-card">{rest}</div>
            })()}
          </section>
        )}
        {(section === 'profiles' || section === 'mcp') && profiles && (
          <section aria-label="Profiles">
            <ProfilesSettings state={profiles} agents={agents ?? []} addAgent={addAgent}
              customAgents={(state.global.customAgents ?? []).map((a) => ({ id: a.id, name: a.name }))}
              onChange={(next) => onProfiles?.(next)}
              mcp={(shown) => mcpSection(state.global.profiles?.find((p) => p.id === shown.id) ?? shown)} />
          </section>
        )}
        {/* Before the profiles load, the servers have a page of their own. */}
        {section === 'mcp' && !profiles && (
          <section aria-labelledby="settings-mcp">
            <h2 id="settings-mcp">MCP servers</h2>
            {mcpSection(profile)}
          </section>
        )}
        {section === 'agents' && (
          <section className="agents-settings" aria-labelledby="settings-agents">
            <h2 id="settings-agents">Agents</h2>
            <p className="lede">Claude Code, Codex and Antigravity are built in. Define custom agents below; a profile picks which agents it uses, with which accounts.</p>
            <OpenCodeSettings executable={state.global.opencodeExecutable ?? ''}
              onSave={async (opencodeExecutable) => { await onUpdate({ global: { opencodeExecutable } }) }} />
            <CustomAgentSettings agents={state.global.customAgents ?? []} defaultAgent={state.global.defaultAgent}
              onSave={async (customAgents, resetDefault) => { await onUpdate({ global: { customAgents, ...(resetDefault ? { defaultAgent: 'claude' } : {}) } }) }} />
          </section>
        )}
        {section === 'phone' && (
          <section aria-labelledby="settings-phone">
            <h2 id="settings-phone">Phone</h2>
            <PhoneSettings
              on={state.global.phoneAccess === true}
              port={state.global.phonePort ?? 8443}
              onUpdate={(values) => onUpdate({ global: values })}
            />
          </section>
        )}
        {section === 'project' && (
          <section aria-labelledby="settings-project">
            <h2 id="settings-project">{settingsProject?.name ?? 'Project'}</h2>
            {settingsProjectPath ? (
              <>
                {settingsProject?.chats
                  ? <p className="lede">Chats work in your second brain{settingsProject.chats.vault ? <>, <span className="mono">{settingsProject.chats.vault}</span></> : ', set under General'}.</p>
                  : <p className="lede mono" title={settingsProjectPath}>{settingsProjectPath}</p>}
                <div className="settings-card">
                  {workspaceDetails && <p className="lede" style={{ whiteSpace: 'pre-line' }}>{workspaceDetails}</p>}
                  {projectFields.filter((f) => !settingsProject?.chats || CHATS_FIELDS.has(f.key)).map((f) => (
                    <fieldset key={f.key} style={{ border: 0, padding: 0, margin: 0 }} disabled={f.key.startsWith('worktree') && projectSettings(state.projects, settingsProjectPath).versionControl === 'perforce'} title={f.key.startsWith('worktree') && projectSettings(state.projects, settingsProjectPath).versionControl === 'perforce' ? 'Worktrees require Git' : undefined}>
                    <Field key={`${settingsProjectPath}:${f.key}`} field={f}
                      value={projectSettings(state.projects, settingsProjectPath)[f.key as keyof ProjectSettings]}
                      onChange={(value) => void update({ project: { path: settingsProjectPath, values: { [f.key]: value } } })} />
                    </fieldset>
                  ))}
                </div>
              </>
            ) : (
              <p className="lede">Open a project to configure its settings.</p>
            )}
          </section>
        )}
        {section === 'shortcuts' && (
          <section aria-labelledby="settings-shortcuts">
            <h2 id="settings-shortcuts">Keyboard shortcuts</h2>
            <Shortcuts settings={state.global} onUpdate={update} />
          </section>
        )}
      </div>
    </main>
  )
}

function Shortcuts({ settings, onUpdate }: { settings: GlobalSettings; onUpdate(patch: SettingsPatch): Promise<void> }): React.JSX.Element {
  const [query, setQuery] = useState('')
  const [problem, setProblem] = useState<{ id: string; message: string; conflict?: string } | null>(null)
  useEffect(() => setProblem(null), [settings.shortcuts, settings.captureShortcut])
  const bindings: Bindings = { ...(settings.captureShortcut !== undefined ? { capture: settings.captureShortcut } : {}), ...settings.shortcuts }
  async function save(id: string, value: string | undefined): Promise<void> {
    const next = { ...bindings }
    if (value === undefined) delete next[id]
    else next[id] = value
    const error = bindingProblem(id, bindingFor(id, next, MAC), next, MAC)
    if (error) { setProblem({ id, ...error }); return }
    setProblem(null)
    // Keep only overrides. Capture's legacy field is reset so it cannot revive a cleared override.
    for (const c of COMMANDS) if (next[c.id] === defaultBinding(c, MAC)) delete next[c.id]
    await onUpdate({ global: { shortcuts: next, captureShortcut: defaultBinding(COMMANDS.find(c => c.id === 'capture')!, MAC) } })
  }
  return <>
    <div className="shortcut-toolbar">
      <input className="setting-text" aria-label="Search keyboard shortcuts" placeholder="Search commands or keys" value={query} onChange={e => setQuery(e.target.value)} />
      <button className="secondary" onClick={() => { setProblem(null); void onUpdate({ global: { shortcuts: {}, captureShortcut: bindingFor('capture', {}, MAC) } }) }}>Reset all</button>
    </div>
    {[...new Set(COMMANDS.filter(c => c.editable).map(c => c.scope))].map(scope => {
      const commands = COMMANDS.filter(c => c.editable && c.scope === scope && `${c.label} ${c.scope} ${bindingFor(c.id, bindings, MAC)}`.toLowerCase().includes(query.toLowerCase()))
      if (!commands.length) return null
      return <section key={scope} className="shortcut-group"><h3>{scope}</h3><div className="settings-card">
        {commands.map(c => {
          const value = bindingFor(c.id, bindings, MAC)
          const changed = value !== defaultBinding(c, MAC)
          return <div key={c.id} id={`command-${c.id}`} className="shortcut-edit-row">
            <div><label htmlFor={`binding-${c.id}`}>{c.label}</label>
              {problem?.id === c.id && <p role="alert" className="error">{problem.message} {problem.conflict && <button className="ghost sm" onClick={() => { setQuery(''); requestAnimationFrame(() => document.getElementById(`binding-${problem.conflict}`)?.focus()) }}>Go to command</button>}</p>}
            </div>
            <ShortcutSetting id={`binding-${c.id}`} label={c.label} command value={value} onChange={v => void save(c.id, v)} />
            <button className="ghost sm" disabled={!changed} aria-label={`Reset ${c.label}`} onClick={() => void save(c.id, undefined)}>Reset</button>
          </div>
        })}
      </div></section>
    })}
  </>
}

/** A text setting, saved when it loses focus or on Enter, with suggestions. */
function TextSetting(props: { id: string; field: SettingField; value: string; onChange(value: string): void }): React.JSX.Element {
  const { id, field } = props
  const [draft, setDraft] = useState(props.value)
  useEffect(() => setDraft(props.value), [props.value])
  const save = (): void => {
    if (draft !== props.value) props.onChange(draft)
  }
  return (
    <>
      <input
        id={id}
        className="setting-text"
        type="text"
        spellCheck={false}
        aria-describedby={`${id}-description`}
        placeholder={field.placeholder}
        list={field.suggestions ? `${id}-suggestions` : undefined}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={save}
        onKeyDown={(e) => {
          if (e.key === 'Enter') save()
          if (e.key === 'Escape') setDraft(props.value)
        }}
      />
      {field.suggestions && (
        <datalist id={`${id}-suggestions`}>
          {field.suggestions.map((s) => (
            <option key={s} value={s} />
          ))}
        </datalist>
      )}
    </>
  )
}

/** A 0 to 100 slider. Saves when let go (not on every step), and previews the chime there. */
function PercentSetting(props: { id: string; field: SettingField; value: number; onChange(value: number): void }): React.JSX.Element {
  const { id, field } = props
  const [draft, setDraft] = useState(props.value)
  useEffect(() => setDraft(props.value), [props.value])
  const commit = (): void => {
    if (draft === props.value) return
    props.onChange(draft)
    if (field.key === 'chimeVolume') void window.gloss.settings.get().then((s) => playChime(s.global.chimeSound, draft))
  }
  return (
    <div className="percent-setting">
      <input id={id} type="range" min={0} max={100} step={5} value={draft} aria-describedby={`${id}-description`}
        style={{ '--fill': `${draft}%` } as React.CSSProperties}
        onChange={(e) => setDraft(Number(e.target.value))} onPointerUp={commit} onKeyUp={commit} onBlur={commit} />
      <output htmlFor={id}>{draft}%</output>
    </div>
  )
}

/** The chime dropdown's actions; NUL-prefixed, so never a sound's file name. */
const IMPORT_CHIME = '\u0000import'
const OPEN_CHIMES = '\u0000folder'

/**
 * Chime sound: a dropdown of the built-in chime, the imported sounds (copies in Gloss's chimes
 * folder), Import a sound… and Open sounds folder, beside a play button. The list refreshes when
 * the window regains focus, so sounds renamed or deleted in the folder show up.
 */
function ChimeSetting(props: { id: string; field: SettingField; value: string; onChange(value: string): void }): React.JSX.Element {
  const { id, field, value } = props
  const [sounds, setSounds] = useState<string[]>([])
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let active = true
    // Optional: test doubles of window.gloss often leave it out.
    const refresh = (): void => void window.gloss?.settings.chimes?.().then((list) => { if (active) setSounds(list) }).catch(() => {})
    refresh()
    window.addEventListener('focus', refresh)
    return () => { active = false; window.removeEventListener('focus', refresh) }
  }, [value])
  const onChange = (next: string): void => {
    setError(null)
    if (next === OPEN_CHIMES) {
      window.gloss.settings.openChimes().then((err) => setError(err)).catch((err: unknown) => setError(errorText(err)))
    } else if (next === IMPORT_CHIME) {
      window.gloss.settings.importChime().then((state) => { if (state) forgetChime() }).catch((err: unknown) => setError(errorText(err)))
    } else {
      props.onChange(next)
    }
  }
  const missing = value !== '' && !sounds.includes(value)
  const options = [
    { value: '', label: field.placeholder ?? 'Built-in chime' },
    ...sounds.map((name) => ({ value: name, label: name })),
    ...(missing ? [{ value, label: `${value} (missing)` }] : []),
    { value: IMPORT_CHIME, label: 'Import a sound…' },
    { value: OPEN_CHIMES, label: 'Open sounds folder' }
  ]
  return (
    <div className="file-setting">
      <div className="file-setting-row">
        <button type="button" className="icon-button" title="Play the chime" aria-label="Play the chime" onClick={() => void window.gloss.settings.get().then((s) => playChime(value, s.global.chimeVolume ?? 100))}>
          <Play aria-hidden />
        </button>
        <Select id={id} ariaLabel={field.label} ariaDescribedBy={`${id}-description`} value={value} options={options} onChange={onChange} />
      </div>
      {error && <p role="alert" className="dialog-error">{error}</p>}
    </div>
  )
}

/** A folder setting: the native folder picker, and Default to clear it. */
function FolderSetting(props: { id: string; field: SettingField; value: string; onChange(value: string): void }): React.JSX.Element {
  const { id, field, value } = props
  const [error, setError] = useState<string | null>(null)
  const pick = (): void => {
    setError(null)
    window.gloss.settings.pickFolder(field.key).catch((err: unknown) => setError(errorText(err)))
  }
  return (
    <div className="folder-setting">
      <div className="folder-setting-row">
        <button id={id} type="button" className="folder-setting-pick" aria-describedby={`${id}-description`} title={value || field.placeholder} onClick={pick}>
          <FolderOpen aria-hidden />
          <span className={value ? 'folder-setting-path' : 'folder-setting-path muted'}>{value || field.placeholder}</span>
        </button>
        {value && <button type="button" className="ghost" title={`Use ${field.placeholder ?? 'the default'}`} onClick={() => props.onChange('')}>Default</button>}
      </div>
      {error && <p role="alert" className="dialog-error">{error}</p>}
    </div>
  )
}

function Field(props: { field: SettingField; value: unknown; onChange(value: unknown): void }): React.JSX.Element {
  const { field, value } = props
  const id = `setting-${field.key}`
  return (
    <div className="setting">
      <div className="setting-copy">
        <label className="setting-label" htmlFor={id}>
          {field.label}
        </label>
        <p className="setting-desc" id={`${id}-description`}>
          {field.description}
        </p>
      </div>
      {field.key === 'externalEditor' ? (
        <EditorSetting id={id} value={typeof value === 'string' ? value : ''} onChange={props.onChange} />
      ) : field.type === 'shortcut' ? (
        <ShortcutSetting id={id} value={typeof value === 'string' ? value : ''} onChange={props.onChange} />
      ) : field.type === 'percent' ? (
        <PercentSetting id={id} field={field} value={typeof value === 'number' ? value : 100} onChange={props.onChange} />
      ) : field.file ? (
        <ChimeSetting id={id} field={field} value={typeof value === 'string' ? value : ''} onChange={props.onChange} />
      ) : field.folder ? (
        <FolderSetting id={id} field={field} value={typeof value === 'string' ? value : ''} onChange={props.onChange} />
      ) : field.type === 'string' ? (
        <TextSetting id={id} field={field} value={typeof value === 'string' ? value : ''} onChange={props.onChange} />
      ) : field.type === 'enum' && SEGMENTED.has(field.key) ? (
        <Segmented
          id={id}
          ariaLabel={field.label}
          ariaDescribedBy={`${id}-description`}
          value={String(value)}
          options={(field.options ?? []).map((o) => ({ value: String(o.value), label: o.label }))}
          onChange={props.onChange}
        />
      ) : field.type === 'enum' ? (
        <Select
          id={id}
          ariaLabel={field.label}
          ariaDescribedBy={`${id}-description`}
          value={String(value ?? field.options?.[0]?.value)}
          options={(field.options ?? []).map((o) => ({ value: String(o.value), label: o.label }))}
          onChange={props.onChange}
        />
      ) : (
        <Switch id={id} ariaLabel={field.label} ariaDescribedBy={`${id}-description`} checked={value === true} onChange={props.onChange} />
      )}
    </div>
  )
}
