// Settings > Profiles (SPEC → Profiles; option D1 and dialog A3 in docs/mocks/profiles.html).
// The page manages one profile's agents and accounts; which account is in use is chosen from the
// sidebar's profile menu. Every change goes through the main process, which writes settings.json
// and credentials.json.
import { useEffect, useRef, useState } from 'react'
import { Braces, Check, ChevronDown, ChevronRight, Cloud, Info, KeyRound, Pencil, Plus, User } from 'lucide-react'
import { ColorPicker, PRESET_COLORS } from './ColorPicker'
import {
  accountKinds, accountNameProblem, cloudProviders, cloudTakesModels, gatewayUrlOk, MODEL_ID, SECRET_NAME,
  type Account, type AccountKind, type AccountStatus, type CloudProvider, type Profile, type ProfilesState
} from '@shared/profiles'
import type { AgentInfo } from '@shared/types'
import { errorText } from './errors'
import { Segmented, Select } from './Select'

const KIND_LABEL: Record<AccountKind, string> = { subscription: 'Subscription', apiKey: 'API key', cloud: 'Cloud', env: 'Variables' }
const KIND_ICON: Record<AccountKind, React.JSX.Element> = { subscription: <User />, apiKey: <KeyRound />, cloud: <Cloud />, env: <Braces /> }
/** Each agent's proxy variables, the rows a new env account starts with. */
const ENV_EXAMPLE: Record<string, string[]> = { claude: ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN'], codex: ['OPENAI_BASE_URL', 'OPENAI_API_KEY'] }
const PROVIDERS: { value: CloudProvider; label: string }[] = [
  { value: 'bedrock', label: 'Amazon Bedrock' },
  { value: 'vertex', label: 'Google Vertex AI' },
  { value: 'foundry', label: 'Microsoft Foundry' },
  { value: 'azure', label: 'Azure OpenAI' },
  { value: 'gateway', label: 'OpenAI-compatible gateway' }
]
/** A Vertex region's placeholder: Claude's models live in a region, OpenAI's and open models on Vertex default to the global location. */
const VERTEX_REGION: Record<string, string> = { claude: 'us-east5', codex: 'global', opencode: 'global' }
/** Example model ids for the Models field, by provider. */
const MODELS_EXAMPLE: Partial<Record<CloudProvider, string>> = {
  bedrock: 'zai.glm-5, deepseek.v3.2', azure: 'DeepSeek-V3.2, Kimi-K2', gateway: 'glm-5, deepseek-v3.2'
}

/** The Models field's text as a list: split at commas and whitespace. */
function modelList(text: string): string[] {
  return text.split(/[\s,]+/).filter(Boolean)
}

/** What an account row says under its name: its login, or what it uses. */
export function accountWho(account: Account, status: AccountStatus | undefined): string {
  if (account.kind === 'subscription') return status?.who ?? (status?.signedIn === false ? '' : account.native ? "The agent's own login" : '')
  if (account.kind === 'apiKey') return account.keyEnv ? `Key from ${account.keyEnv}` : status?.hasKey === false ? 'No key' : 'API key'
  if (account.kind === 'cloud') {
    const provider = PROVIDERS.find((p) => p.value === account.provider)?.label ?? 'Cloud'
    const model = account.models?.length ? ` · ${account.models[0]}${account.models.length > 1 ? ` +${account.models.length - 1}` : ''}` : ''
    if (account.provider === 'bedrock') return `${provider} · ${account.awsProfile ? `AWS profile ${account.awsProfile}` : 'API key'} · ${account.region ?? ''}${model}`
    if (account.provider === 'vertex') return `${provider} · ${account.project ?? ''} · ${account.region ?? ''}${model}`
    if (account.provider === 'azure') return `${provider} · ${account.resource ?? ''}${account.deployment ? ` · ${account.deployment}` : ''}${model}`
    if (account.provider === 'gateway') {
      let host = account.url ?? ''
      try { host = new URL(host).host } catch { /* Shown as saved. */ }
      return `${provider} · ${host}${model}`
    }
    return `${provider} · ${account.resource ?? ''}`
  }
  const n = account.variables?.length ?? 0
  return `${n} ${n === 1 ? 'variable' : 'variables'}`
}

type Props = {
  state: ProfilesState
  agents: AgentInfo[]
  /** The custom agents defined in Settings > Agents (their ids), which a profile can add. */
  customAgents: { id: string; name: string }[]
  /** Opens with the Add an agent menu open (first run). */
  addAgent?: boolean
  onChange(state: ProfilesState): void
  /** The shown profile's MCP servers section, under its agents. */
  mcp?(profile: Profile): React.ReactNode
}

export function ProfilesSettings(props: Props): React.JSX.Element {
  const { state } = props
  /** The profile this page shows; the window's own to begin with. */
  const [shownId, setShownId] = useState(state.current)
  const profile = state.profiles.find((p) => p.id === shownId) ?? state.profiles.find((p) => p.id === state.current) ?? state.profiles[0]
  const [titleMenu, setTitleMenu] = useState(false)
  const [colorPop, setColorPop] = useState(false)
  /** The color being picked, saved when the picker closes. */
  const [color, setColor] = useState<string | null>(null)
  const [agentMenu, setAgentMenu] = useState(props.addAgent === true)
  const [renaming, setRenaming] = useState(false)
  const [newProfile, setNewProfile] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [dialog, setDialog] = useState<{ agent: string; account?: Account } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const root = useRef<HTMLDivElement>(null)

  // The picked color is saved once, when the picker closes, not on every drag.
  useEffect(() => {
    if (colorPop || color === null) return
    if (!profile || color === profile.color.toLowerCase()) setColor(null)
    else void run(() => window.gloss.profiles.recolor(profile.id, color)).then(() => setColor(null))
  }, [colorPop])

  useEffect(() => {
    if (!titleMenu && !colorPop && !agentMenu) return
    const close = (e: MouseEvent): void => {
      if (e.target instanceof Element && e.target.closest('.pf-pop, .pf-pop-anchor')) return
      setTitleMenu(false)
      setColorPop(false)
      setAgentMenu(false)
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      e.stopPropagation()
      setTitleMenu(false)
      setColorPop(false)
      setAgentMenu(false)
    }
    window.addEventListener('mousedown', close)
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [titleMenu, colorPop, agentMenu])

  async function run(action: () => Promise<ProfilesState>): Promise<void> {
    setError(null)
    try {
      props.onChange(await action())
    } catch (err) {
      setError(errorText(err))
    }
  }

  if (!profile) return <p className="lede">No profiles.</p>
  const name = (id: string): string => props.agents.find((a) => a.id === id)?.name ?? props.customAgents.find((a) => a.id === id)?.name ?? id
  const agentIds = Object.keys(profile.agents)
  const builtIn = props.agents.filter((a) => !a.id.startsWith('custom:')).map((a) => ({ id: a.id, name: a.name }))
  const missing = [...builtIn, ...props.customAgents].filter((a) => !profile.agents[a.id])

  const agentPicker = agentMenu && (
    <div className="menu pf-pop pf-agent-menu" role="menu">
      {missing.map((a) => (
        <button key={a.id} role="menuitem" onClick={() => { setAgentMenu(false); setDialog({ agent: a.id }) }}>{a.name}</button>
      ))}
    </div>
  )

  return (
    <div className="pf-page" ref={root} style={{ ['--pc' as string]: color ?? profile.color }}>
      <div className="pf-titlerow">
        <span className="pf-pop-anchor">
          <button className="pf-dot" title="Color" aria-label="Profile color" onClick={() => setColorPop((o) => !o)} />
          {colorPop && (
            <div className="pf-pop pf-colors" role="dialog" aria-label="Profile color">
              <ColorPicker value={color ?? profile.color} onChange={setColor} />
            </div>
          )}
        </span>
        {renaming ? (
          <RenameTitle name={profile.name} onDone={(value) => {
            setRenaming(false)
            if (value !== null && value !== profile.name) void run(() => window.gloss.profiles.rename(profile.id, value))
          }} />
        ) : (
          <span className="pf-pop-anchor">
            <button className="pf-titlebtn" aria-haspopup="menu" aria-expanded={titleMenu} title="Switch profiles. Double-click to rename."
              onClick={() => setTitleMenu((o) => !o)} onDoubleClick={() => { setTitleMenu(false); setRenaming(true) }}>
              <h2>{profile.name}</h2>
              <ChevronDown />
            </button>
            {titleMenu && (
              <div className="menu pf-pop pf-title-menu" role="menu">
                {state.profiles.map((p) => (
                  <button key={p.id} role="menuitemradio" aria-checked={p.id === profile.id} className="profile-item" style={{ ['--pc' as string]: p.color }}
                    onClick={() => { setTitleMenu(false); setShownId(p.id) }}>
                    <span className="profile-dot" aria-hidden />
                    <span className="profile-item-name">{p.name}</span>
                    {p.id === profile.id && <Check className="profile-check" aria-hidden />}
                  </button>
                ))}
              </div>
            )}
          </span>
        )}
        <button className="pf-newbtn" title="New profile" aria-label="New profile" onClick={() => setNewProfile(true)}><Plus /></button>
      </div>
      {(error || state.error) && <p className="settings-problem" role="alert">{error ?? state.error}</p>}

      {agentIds.length === 0 && <p className="pf-none">No agents in {profile.name} yet.</p>}
      {agentIds.map((agent) => (
        <section key={agent} className="pf-sec" aria-label={name(agent)}>
          <div className="pf-sechead">
            <h3>{name(agent)}</h3>
            <button className="pf-textbtn" onClick={() => setDialog({ agent })}>Add account</button>
          </div>
          <div className="pf-group">
            {profile.agents[agent].accounts.map((a) => {
              const status = state.status[`${profile.id}/${a.id}`]
              const who = accountWho(a, status)
              return (
                <button key={a.id} className="pf-row" onClick={() => setDialog({ agent, account: a })}>
                  <span className="pf-row-text">
                    {a.name}
                    {who && <span className="pf-sub">{who}</span>}
                  </span>
                  {status?.signedIn === false && <span className="pf-signedout">Signed out</span>}
                  {status?.hasKey === false && <span className="pf-signedout">No key</span>}
                  <ChevronRight className="pf-chev" />
                </button>
              )
            })}
          </div>
        </section>
      ))}
      {missing.length > 0 && (
        <section className="pf-sec pf-addsec">
          <div className="pf-group">
            <button className="pf-row pf-addrow" aria-haspopup="menu" aria-expanded={agentMenu} onClick={() => setAgentMenu((o) => !o)}>
              <Plus className="pf-addicon" aria-hidden />
              <span className="pf-row-text">Add an agent</span>
              <ChevronDown className="pf-chev" />
            </button>
          </div>
          {agentPicker}
        </section>
      )}

      {props.mcp?.(profile)}

      <div className="pf-foot">
        <button className="pf-delete" disabled={state.profiles.length < 2} title={state.profiles.length < 2 ? "You can't delete your only profile" : undefined}
          onClick={() => setConfirmDelete(true)}>
          Delete profile
        </button>
      </div>

      {newProfile && (
        <NewProfileDialog
          taken={state.profiles.map((p) => p.name)}
          onCancel={() => setNewProfile(false)}
          onCreate={async (n, c) => {
            const id = await window.gloss.profiles.create(n, c)
            props.onChange(await window.gloss.profiles.state())
            setShownId(id)
            setNewProfile(false)
          }}
        />
      )}
      {confirmDelete && (
        <div className="dialog-backdrop">
          <div className="dialog" role="alertdialog" aria-modal="true" aria-labelledby="pf-delete-title">
            <h2 id="pf-delete-title">Delete “{profile.name}”?</h2>
            <p className="muted">Its projects stay on disk. Its sessions, accounts and their logins are removed from Gloss.</p>
            <div className="dialog-actions">
              <button className="ghost" autoFocus onClick={() => setConfirmDelete(false)}>Cancel</button>
              <button className="danger" onClick={() => {
                setConfirmDelete(false)
                const id = profile.id
                setShownId(state.profiles.find((p) => p.id !== id)?.id ?? state.current)
                void run(() => window.gloss.profiles.delete(id))
              }}>Delete</button>
            </div>
          </div>
        </div>
      )}
      {dialog && (
        <AccountDialog
          profile={profile}
          agent={dialog.agent}
          agentName={name(dialog.agent)}
          account={dialog.account}
          status={state.status}
          onClose={() => setDialog(null)}
          onSaved={(next) => { props.onChange(next); setDialog(null) }}
        />
      )}
    </div>
  )
}

/** The title renamed in place: Enter saves, Esc cancels, leaving saves. */
function RenameTitle({ name, onDone }: { name: string; onDone(value: string | null): void }): React.JSX.Element {
  const [value, setValue] = useState(name)
  const done = useRef(false)
  const finish = (save: boolean): void => {
    if (done.current) return
    done.current = true
    onDone(save && value.trim() ? value.trim() : null)
  }
  return (
    <span className="pf-renaming">
      <input className="pf-title-input" aria-label="Profile name" autoFocus value={value}
        onFocus={(e) => e.target.setSelectionRange(0, e.target.value.length, 'forward')}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') finish(true)
          if (e.key === 'Escape') { e.stopPropagation(); finish(false) }
        }}
        onBlur={() => finish(true)} />
    </span>
  )
}

function NewProfileDialog(props: { taken: string[]; onCancel(): void; onCreate(name: string, color: string): Promise<void> }): React.JSX.Element {
  const [name, setName] = useState('')
  const [color, setColor] = useState(PRESET_COLORS[4])
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const problem = !name.trim() ? 'Enter a name' : props.taken.some((t) => t.trim().toLowerCase() === name.trim().toLowerCase()) ? 'Another profile has that name' : null
  async function create(): Promise<void> {
    if (problem || busy) return
    setBusy(true)
    setError(null)
    try {
      await props.onCreate(name.trim(), color)
    } catch (err) {
      setError(errorText(err))
      setBusy(false)
    }
  }
  return (
    <div className="dialog-backdrop" onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); props.onCancel() } }}>
      <div className="pf-dialog" style={{ ['--pc' as string]: color }} role="dialog" aria-modal="true" aria-labelledby="pf-new-title">
        <div className="pf-dhead"><h2 id="pf-new-title">New profile</h2></div>
        <div className="pf-form solo">
          <div className="pf-field">
            <label htmlFor="pf-new-name">Name</label>
            <input id="pf-new-name" className="pf-input" autoFocus placeholder="e.g. Side project" value={name}
              onChange={(e) => setName(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') void create() }} />
          </div>
          <div className="pf-field">
            <label>Color</label>
            <ColorPicker value={color} onChange={setColor} />
          </div>
          {error && <p className="dialog-error">{error}</p>}
        </div>
        <div className="pf-actions">
          <button className="ghost" onClick={props.onCancel}>Cancel</button>
          <button className="primary" disabled={!!problem || busy} title={problem ?? undefined} onClick={() => void create()}>Create profile</button>
        </div>
      </div>
    </div>
  )
}

type VarRow = { key: number; name: string; value: string | null }
let varKey = 0

/**
 * Add or Edit account (A3): the name as the editable title beside the agent and profile chips,
 * the kinds the agent takes in a rail, the chosen kind's form. A fixed size; no explanatory text.
 */
export function AccountDialog(props: {
  profile: Profile
  agent: string
  agentName: string
  /** Editing this account; adding one without it. */
  account?: Account
  status: Record<string, AccountStatus>
  onClose(): void
  onSaved(state: ProfilesState): void
}): React.JSX.Element {
  const { profile, agent, account } = props
  const editing = !!account
  const kinds = accountKinds(agent)
  const providers = PROVIDERS.filter((p) => cloudProviders(agent).includes(p.value))
  const [name, setName] = useState(account?.name ?? props.agentName)
  const [kind, setKind] = useState<AccountKind>(account?.kind ?? kinds[0])
  const [id, setId] = useState<string | null>(account?.id ?? null)
  const [provider, setProvider] = useState<CloudProvider>(account?.provider ?? providers[0]?.value ?? 'bedrock')
  const azure = provider === 'foundry' || provider === 'azure'
  const [region, setRegion] = useState(account?.region ?? '')
  // Antigravity reaches Bedrock through its OpenAI-compatible endpoint, which takes an API key only.
  const bedrockKeyOnly = agent === 'antigravity'
  const [bedrockChoice, setBedrockAuth] = useState<'profile' | 'key'>(account && account.provider === 'bedrock' && !account.awsProfile ? 'key' : 'profile')
  const bedrockAuth = bedrockKeyOnly ? 'key' : bedrockChoice
  const takesModels = cloudTakesModels(agent, provider)
  const [url, setUrl] = useState(account?.url ?? '')
  const [models, setModels] = useState((account?.models ?? []).join(', '))
  const [awsProfile, setAwsProfile] = useState(account?.awsProfile ?? '')
  const [project, setProject] = useState(account?.project ?? '')
  const [resource, setResource] = useState(account?.resource ?? '')
  const [deployment, setDeployment] = useState(account?.deployment ?? '')
  const [key, setKey] = useState('')
  const [hasKey, setHasKey] = useState(false)
  const [vars, setVars] = useState<VarRow[]>(() =>
    account?.kind === 'env' ? [] : (ENV_EXAMPLE[agent] ?? ['']).map((n) => ({ key: varKey++, name: n, value: '' })))
  const [login, setLogin] = useState<AccountStatus | undefined>(account ? props.status[`${profile.id}/${account.id}`] : undefined)
  const [busy, setBusy] = useState<null | 'signIn' | 'save' | 'remove'>(null)
  const [error, setError] = useState<string | null>(null)
  const [removeArmed, setRemoveArmed] = useState(false)
  const nameInput = useRef<HTMLInputElement>(null)

  // A new account's id, reserved now: a subscription signs in to its folder before it's saved.
  useEffect(() => {
    if (id !== null) return
    void window.gloss.profiles.newAccountId(profile.id, props.agentName).then(setId).catch((err: unknown) => setError(errorText(err)))
  }, [id, profile.id, props.agentName])

  // An edited account's stored secrets, as far as the dialog may see them.
  useEffect(() => {
    if (!account) return
    void window.gloss.profiles.secrets(profile.id, account.id).then((s) => {
      setHasKey(s.hasKey)
      if (account.kind === 'env') {
        const names = account.variables ?? Object.keys(s.variables)
        setVars(names.length ? names.map((n) => ({ key: varKey++, name: n, value: s.variables[n] ?? null })) : [{ key: varKey++, name: '', value: '' }])
      }
    }).catch((err: unknown) => setError(errorText(err)))
  }, [account, profile.id])

  const problem = accountNameProblem(profile, name, account?.id)
  const needsLogin = kind === 'subscription' && !editing && !login?.signedIn
  const formProblem = ((): string | null => {
    if (kind === 'apiKey' && !key.trim() && !(editing && account?.kind === 'apiKey' && (hasKey || account.keyEnv))) return 'Enter the API key'
    if (kind === 'cloud') {
      if (!azure && provider !== 'gateway' && !region.trim()) return 'Enter a region'
      if (provider === 'vertex' && !project.trim()) return 'Enter a Google Cloud project'
      if (azure && !resource.trim()) return 'Enter an Azure resource'
      if (provider === 'azure' && /^http:/i.test(resource.trim())) return 'The endpoint must start with https://'
      if (provider === 'azure' && agent === 'codex' && !deployment.trim()) return 'Enter the deployment'
      if (provider === 'gateway' && !url.trim()) return 'Enter the gateway URL'
      if (provider === 'gateway' && !gatewayUrlOk(url.trim())) return 'The URL must start with https:// (http only for this machine)'
      if (takesModels && modelList(models).some((m) => !MODEL_ID.test(m))) return 'Model ids have no spaces or commas'
      if (takesModels && new Set(modelList(models)).size !== modelList(models).length) return 'A model is listed twice'
      if (takesModels && !modelList(models).length) return agent === 'antigravity' ? 'List at least one model' : 'List at least one deployment'
      if ((provider === 'azure' || provider === 'gateway') && !key.trim() && !(editing && hasKey)) return 'Enter the API key'
      if (provider === 'bedrock' && bedrockAuth === 'profile' && !awsProfile.trim()) return 'Enter an AWS profile'
      if (provider === 'bedrock' && bedrockAuth === 'key' && !key.trim() && !(editing && hasKey)) return 'Enter the API key'
    }
    if (kind === 'env') {
      const named = vars.filter((v) => v.name.trim())
      if (named.some((v) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(v.name.trim()))) return 'Variable names are letters, digits and underscores'
      if (new Set(named.map((v) => v.name.trim().toUpperCase())).size !== named.length) return 'A variable is listed twice'
    }
    return null
  })()
  const blocked = problem ?? (needsLogin ? 'Sign in first' : null) ?? formProblem

  async function signIn(): Promise<void> {
    if (!id) return
    setBusy('signIn')
    setError(null)
    try {
      setLogin(await window.gloss.profiles.signIn(profile.id, agent, id))
    } catch (err) {
      setError(errorText(err))
      setLogin(await window.gloss.profiles.accountStatus(profile.id, agent, id).catch(() => undefined))
    } finally {
      setBusy(null)
    }
  }

  async function signOut(): Promise<void> {
    if (!id) return
    setBusy('signIn')
    setError(null)
    try {
      const next = await window.gloss.profiles.signOut(profile.id, agent, id)
      setLogin(next.status[`${profile.id}/${id}`] ?? { signedIn: false })
      if (editing) props.onSaved(next)
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(null)
    }
  }

  async function save(): Promise<void> {
    if (!id || blocked || busy) return
    setBusy('save')
    setError(null)
    const base: Account = { id, name: name.trim(), kind, ...(account?.native ? { native: true } : {}), ...(account?.keyEnv && kind === account.kind ? { keyEnv: account.keyEnv } : {}) }
    if (kind === 'cloud') {
      base.provider = provider
      if (!azure) base.region = region.trim()
      if (provider === 'vertex') base.project = project.trim()
      if (azure) base.resource = resource.trim()
      if (provider === 'azure' && agent === 'codex') base.deployment = deployment.trim()
      if (provider === 'bedrock' && bedrockAuth === 'profile') base.awsProfile = awsProfile.trim()
      if (provider === 'gateway') base.url = url.trim()
      if (takesModels && modelList(models).length) base.models = modelList(models)
    }
    const typedKey = key.trim() && (kind === 'apiKey' || (kind === 'cloud' && provider !== 'vertex' && !(provider === 'bedrock' && bedrockAuth === 'profile'))) ? key.trim() : undefined
    const variables = kind === 'env'
      ? Object.fromEntries(vars.filter((v) => v.name.trim() && (v.value === null || v.value !== '')).map((v) => [v.name.trim(), v.value]))
      : undefined
    try {
      props.onSaved(await window.gloss.profiles.saveAccount(profile.id, agent, { account: base, ...(typedKey ? { key: typedKey } : {}), ...(variables ? { variables } : {}) }))
    } catch (err) {
      setError(errorText(err))
      setBusy(null)
    }
  }

  async function remove(): Promise<void> {
    if (!account) return
    if (!removeArmed) { setRemoveArmed(true); return }
    setBusy('remove')
    try {
      props.onSaved(await window.gloss.profiles.removeAccount(profile.id, agent, account.id))
    } catch (err) {
      setError(errorText(err))
      setBusy(null)
    }
  }

  const field = (label: string, control: React.JSX.Element, htmlFor?: string, tip?: string): React.JSX.Element => (
    <div className="pf-field">
      <label htmlFor={htmlFor}>{label}{tip && <span className="pf-tip" title={tip} aria-label={tip}><Info aria-hidden /></span>}</label>
      {control}
    </div>
  )
  const keyField = (label: string): React.JSX.Element => field(label, (
    <input id="pf-key" className="pf-input mono" type="password" autoComplete="off" spellCheck={false} value={key}
      placeholder={editing && hasKey ? 'Stored. Type a new key to replace it.' : ''} onChange={(e) => setKey(e.target.value)} />
  ), 'pf-key')

  const form = ((): React.JSX.Element => {
    if (kind === 'subscription') {
      const signedIn = !!login?.signedIn
      const [email, plan] = (login?.who ?? '').split(' · ')
      return field('Account', signedIn || (account?.native && login?.signedIn !== false) ? (
        <div className="pf-card">
          <span className="pf-av" aria-hidden>{(email || props.agentName)[0]?.toUpperCase()}</span>
          <span className="pf-who"><b>{email || 'Signed in'}</b>{plan && <span>{plan}</span>}</span>
          {account?.native
            ? <span className="pf-hint" title="This account uses the agent's own login. Sign out in the agent itself.">Agent's own login</span>
            : <button className="ghost sm" disabled={busy !== null} onClick={() => void signOut()}>Sign out</button>}
        </div>
      ) : (
        <div className="pf-card">
          <span className="pf-av empty" aria-hidden><User /></span>
          <span className="pf-who"><b>{busy === 'signIn' ? 'Waiting for sign-in…' : 'Not signed in'}</b><span>{busy === 'signIn' ? 'Finish in your browser' : props.agentName}</span></span>
          <button className="secondary sm" disabled={!id || busy !== null} onClick={() => void signIn()}>Sign in</button>
        </div>
      ))
    }
    if (kind === 'apiKey') return keyField('API key')
    if (kind === 'cloud') return (
      <>
        <div className="pf-two">
          {field('Provider', <Select id="pf-provider" ariaLabel="Provider" value={provider} options={providers} onChange={(v) => setProvider(v as CloudProvider)} />)}
          {azure
            ? field('Resource', <input id="pf-resource" className="pf-input" spellCheck={false} value={resource} onChange={(e) => setResource(e.target.value)}
                placeholder={provider === 'azure' ? 'Name or https:// endpoint' : ''} />, 'pf-resource')
            : provider === 'gateway'
              ? field('URL', <input id="pf-url" className="pf-input mono" spellCheck={false} placeholder="https://gateway.example.com" value={url} onChange={(e) => setUrl(e.target.value)} />, 'pf-url')
              : field(provider === 'vertex' && agent !== 'claude' ? 'Location' : 'Region', <input id="pf-region" className="pf-input" spellCheck={false}
                placeholder={provider === 'bedrock' ? 'us-east-1' : VERTEX_REGION[agent] ?? 'us-east5'} value={region} onChange={(e) => setRegion(e.target.value)} />, 'pf-region')}
        </div>
        {provider === 'vertex' && field('Project', <input id="pf-project" className="pf-input" spellCheck={false} value={project} onChange={(e) => setProject(e.target.value)} />, 'pf-project')}
        {provider === 'vertex' && <p className="pf-help">Signs in with your Google Cloud login: run <code>gcloud auth application-default login</code> once.</p>}
        {provider === 'azure' && agent === 'codex' && field('Deployment', <input id="pf-deployment" className="pf-input" spellCheck={false} placeholder="The model deployment's name" value={deployment} onChange={(e) => setDeployment(e.target.value)} />, 'pf-deployment')}
        {provider === 'bedrock' && bedrockKeyOnly && keyField('API key')}
        {provider === 'bedrock' && !bedrockKeyOnly && field('Credentials', (
          <div className="pf-credentials">
            <Segmented id="pf-bedrock-auth" ariaLabel="Credentials" value={bedrockAuth}
              options={[{ value: 'profile', label: 'AWS profile' }, { value: 'key', label: 'API key' }]} onChange={(v) => setBedrockAuth(v as 'profile' | 'key')} />
            {bedrockAuth === 'profile'
              ? <input className="pf-input" aria-label="AWS profile" value={awsProfile} onChange={(e) => setAwsProfile(e.target.value)} />
              : <input className="pf-input mono" aria-label="API key" type="password" autoComplete="off" value={key}
                  placeholder={editing && hasKey ? 'Stored. Type a new key to replace it.' : ''} onChange={(e) => setKey(e.target.value)} />}
          </div>
        ))}
        {(azure || provider === 'gateway') && keyField('API key')}
        {takesModels && field(agent === 'antigravity' ? 'Models' : 'Deployments', (
          <input id="pf-models" className="pf-input mono" spellCheck={false} value={models} onChange={(e) => setModels(e.target.value)} placeholder={MODELS_EXAMPLE[provider] ?? ''} />
        ), 'pf-models', agent === 'antigravity'
          ? 'Antigravity offers only these models. The first also runs its subagents and names conversations.'
          : 'Your Azure deployment names. The first is the default and names conversations.')}
      </>
    )
    return field('Variables', (
      <div className="pf-vars">
        {vars.map((v, i) => (
          <div key={v.key} className="pf-var">
            <input className="pf-input mono" placeholder="NAME" aria-label="Variable name" spellCheck={false} value={v.name}
              onChange={(e) => setVars(vars.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))} />
            <input className="pf-input mono" placeholder={v.value === null ? 'Stored. Type to replace it.' : 'value'} aria-label={`${v.name || 'Variable'} value`} spellCheck={false}
              type={SECRET_NAME.test(v.name) ? 'password' : 'text'} autoComplete="off" value={v.value ?? ''}
              onChange={(e) => setVars(vars.map((x, j) => (j === i ? { ...x, value: e.target.value } : x)))} />
          </div>
        ))}
        <button className="secondary sm pf-add" onClick={() => setVars([...vars, { key: varKey++, name: '', value: '' }])}><Plus />Variable</button>
      </div>
    ))
  })()

  const selectName = (e: React.MouseEvent): void => {
    if (e.target instanceof HTMLInputElement) return
    e.preventDefault()
    const input = nameInput.current
    input?.focus()
    input?.setSelectionRange(0, input.value.length, 'forward')
  }

  return (
    <div className="dialog-backdrop" onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); props.onClose() } }}>
      <div className={kinds.length > 1 && !editing ? 'pf-dialog wide' : 'pf-dialog'} tabIndex={-1} autoFocus style={{ ['--pc' as string]: profile.color }} role="dialog" aria-modal="true" aria-label={editing ? `Edit ${account.name}` : `New ${props.agentName} account`}>
        <div className="pf-dhead">
          <label className="pf-titlefield" title="Name" onMouseDown={selectName}>
            <input ref={nameInput} value={name} placeholder="Name" aria-label="Account name"
              onChange={(e) => setName(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') void save() }} />
            <Pencil aria-hidden />
          </label>
          <span className="pf-grow" />
          <span className="pf-chip">{props.agentName}</span>
          <span className="pf-chip"><span className="profile-dot" style={{ ['--pc' as string]: profile.color }} aria-hidden />{profile.name}</span>
        </div>
        {kinds.length > 1 && !editing ? (
          <div className="pf-cols">
            <nav className="pf-rail" aria-label="Account type">
              {kinds.map((k) => (
                <button key={k} className={k === kind ? 'on' : undefined} aria-current={k === kind ? 'true' : undefined} onClick={() => setKind(k)}>
                  {KIND_ICON[k]}{KIND_LABEL[k]}
                </button>
              ))}
            </nav>
            <div className="pf-form">{form}{error && <p className="dialog-error">{error}</p>}</div>
          </div>
        ) : (
          <div className="pf-form solo">{form}{error && <p className="dialog-error">{error}</p>}</div>
        )}
        <div className="pf-actions">
          {editing && (
            <button className="pf-remove" disabled={busy !== null} onClick={() => void remove()}>
              {removeArmed ? (profile.agents[agent]?.accounts.length === 1 ? `Remove it and ${props.agentName}?` : 'Remove it?') : 'Remove'}
            </button>
          )}
          <span className="pf-grow" />
          <button className="ghost" onClick={props.onClose}>Cancel</button>
          <button className="primary" disabled={!!blocked || busy !== null || !id} title={blocked ?? undefined} onClick={() => void save()}>Save</button>
        </div>
      </div>
    </div>
  )
}
