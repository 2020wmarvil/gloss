// The profile row at the foot of the sidebar and its menu (SPEC → Profiles; layout A in
// docs/mocks/profile-menu.html): the profiles with their avatars, one row per agent with its
// active account and status underneath (its accounts open beside the menu), and Manage profiles.
import { useEffect, useRef, useState } from 'react'
import { Asterisk, Bot, Check, ChevronRight, ChevronsUpDown, Settings, SquareTerminal } from 'lucide-react'
import type { Account, AccountStatus, Profile, ProfilesState } from '@shared/profiles'

/** The profile's avatar: its color and initial. */
export function ProfileAvatar({ profile, size = 28 }: { profile: Pick<Profile, 'name' | 'color'>; size?: number }): React.JSX.Element {
  return (
    <span
      className="profile-avatar"
      aria-hidden
      style={{ ['--pc' as string]: profile.color, width: size, height: size, fontSize: Math.round(size * 0.46), borderRadius: Math.round(size * 0.28) }}
    >
      {[...profile.name.trim()][0]?.toUpperCase() ?? '?'}
    </span>
  )
}

/** How an account's name is colored: green once signed in or its key is stored, amber when signed
 *  out or missing its key, plain when there's nothing Gloss can check (environment accounts, a
 *  login it can't read). */
export function accountState(status: AccountStatus | undefined): 'ready' | 'out' | 'unknown' {
  if (status?.signedIn === false || status?.hasKey === false) return 'out'
  if (status?.signedIn === true || status?.hasKey === true) return 'ready'
  return 'unknown'
}

/** An account's name, colored by its status, with the status as its tooltip. */
function AccountName({ name, status, wrap }: { name: string; status: AccountStatus | undefined; wrap?: boolean }): React.JSX.Element {
  const state = accountState(status)
  const title =
    state === 'out' ? (status?.hasKey === false ? 'No key stored' : 'Not signed in')
    : state === 'ready' ? (status?.who ?? (status?.hasKey ? 'Key stored' : 'Signed in'))
    : status?.signedIn === null ? "Gloss can't tell whether it's signed in" : undefined
  return <span className="account-name" data-state={state} title={title}>{wrap ? `(${name})` : name}</span>
}

/** A neutral tile for an agent, so the profile colors stay the only color in the menu. */
function AgentGlyph({ id }: { id: string }): React.JSX.Element {
  const Icon = id === 'claude' ? Asterisk : id === 'codex' ? SquareTerminal : Bot
  return <span className="agent-glyph" aria-hidden><Icon /></span>
}

export function ProfileRow(props: {
  state: ProfilesState
  /** Agent names by id, for the agent rows. */
  agentName(id: string): string
  onSwitch(id: string): void
  onSetActive(profileId: string, agent: string, accountId: string): void
  onManage(): void
}): React.JSX.Element | null {
  const { state } = props
  const [open, setOpen] = useState(false)
  /** The agent whose accounts show beside the menu. */
  const [agent, setAgent] = useState<string | null>(null)
  /** Where the accounts menu sits: level with its agent's row. */
  const [subTop, setSubTop] = useState(0)
  const root = useRef<HTMLDivElement>(null)
  const showAccounts = (id: string, row: HTMLElement): void => {
    const wrap = root.current?.getBoundingClientRect()
    if (wrap) setSubTop(row.getBoundingClientRect().top - wrap.top - 6)
    setAgent(id)
  }
  const current = state.profiles.find((p) => p.id === state.current) ?? state.profiles[0]

  useEffect(() => {
    if (!open) return
    const close = (e: Event): void => {
      if (e.target instanceof Node && root.current?.contains(e.target)) return
      setOpen(false)
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      if (agent) setAgent(null)
      else setOpen(false)
    }
    window.addEventListener('mousedown', close)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('keydown', onKey)
    }
  }, [open, agent])

  if (!current) return null
  const agents = Object.keys(current.agents)
  const accounts = agent ? current.agents[agent]?.accounts ?? [] : []
  const active = (id: string): Account | undefined => current.agents[id]?.accounts.find((a) => a.id === current.agents[id].active)

  return (
    <div className="profile-row-wrap" ref={root} style={{ ['--pc' as string]: current.color }}>
      <button
        className="profile-row"
        aria-haspopup="menu"
        aria-expanded={open}
        title={`${current.name}: switch profiles and accounts`}
        onClick={() => {
          setOpen((o) => !o)
          setAgent(null)
        }}
      >
        <ProfileAvatar profile={current} />
        <b className="profile-row-name">{current.name}</b>
        <ChevronsUpDown className="caret" />
      </button>
      {open && (
        <div className="menu profile-menu" role="menu">
          <div className="menu-label" aria-hidden>Profiles</div>
          {state.profiles.map((p) => (
            <button
              key={p.id}
              role="menuitemradio"
              aria-checked={p.id === current.id}
              className={p.id === current.id ? 'profile-item current' : 'profile-item'}
              onMouseEnter={() => setAgent(null)}
              onClick={() => {
                // The menu stays open, so you can switch again or change an account in the new profile.
                if (p.id !== current.id) props.onSwitch(p.id)
              }}
            >
              <ProfileAvatar profile={p} size={20} />
              <span className="profile-item-name">{p.name}</span>
              {p.id === current.id && <Check className="profile-check" aria-hidden />}
            </button>
          ))}
          {agents.length > 0 && (
            <>
              <hr />
              <div className="menu-label" aria-hidden>Agents in {current.name}</div>
            </>
          )}
          {agents.map((id) => {
            const account = active(id)
            const status = account ? state.status[`${current.id}/${account.id}`] : undefined
            const label = (
              <>
                <AgentGlyph id={id} />
                <span className="profile-item-name">
                  {props.agentName(id)} {account && <AccountName name={account.name} status={status} wrap />}
                </span>
              </>
            )
            // With one account there's nothing to switch to: the row opens Manage profiles instead.
            if ((current.agents[id]?.accounts.length ?? 0) < 2)
              return (
                <button
                  key={id}
                  role="menuitem"
                  className="profile-item agent-row"
                  onMouseEnter={() => setAgent(null)}
                  onClick={() => {
                    setOpen(false)
                    props.onManage()
                  }}
                >
                  {label}
                </button>
              )
            return (
              <button
                key={id}
                role="menuitem"
                aria-haspopup="menu"
                aria-expanded={agent === id}
                className={agent === id ? 'profile-item agent-row hov' : 'profile-item agent-row'}
                onMouseEnter={(e) => showAccounts(id, e.currentTarget)}
                onClick={(e) => { if (agent === id) setAgent(null); else showAccounts(id, e.currentTarget) }}
              >
                {label}
                <ChevronRight className="profile-chevron" aria-hidden />
              </button>
            )
          })}
          <hr />
          <button
            role="menuitem"
            className="profile-item manage"
            onMouseEnter={() => setAgent(null)}
            onClick={() => {
              setOpen(false)
              props.onManage()
            }}
          >
            <Settings className="profile-item-icon" aria-hidden />
            <span className="profile-item-name">Manage profiles</span>
          </button>
        </div>
      )}
      {open && agent && (
        <div className="menu profile-submenu" role="menu" aria-label={`${props.agentName(agent)} accounts`} style={{ top: subTop }}>
          {accounts.map((a) => {
            const on = a.id === current.agents[agent].active
            return (
              <button
                key={a.id}
                role="menuitemradio"
                aria-checked={on}
                className="profile-item"
                onClick={() => {
                  // The menus stay open; the check moves to the account picked.
                  if (!on) props.onSetActive(current.id, agent, a.id)
                }}
              >
                <span className="profile-item-name">
                  <AccountName name={a.name} status={state.status[`${current.id}/${a.id}`]} />
                </span>
                {on && <Check className="profile-check" aria-hidden />}
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}
