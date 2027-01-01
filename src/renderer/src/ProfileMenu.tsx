// The profile row at the foot of the sidebar and its menu (SPEC → Profiles, option M2 in
// docs/mocks/profiles.html): the profiles, one row per agent with its active account (its
// accounts open beside the menu), and Manage….
import { useEffect, useRef, useState } from 'react'
import { Check, ChevronRight, ChevronsUpDown, Settings } from 'lucide-react'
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

/** How an account's status dot reads: usable, signed out (or no key), or unknown. */
export function accountState(status: AccountStatus | undefined): 'ok' | 'out' | 'unknown' {
  if (!status) return 'ok'
  if (status.signedIn === false || status.hasKey === false) return 'out'
  if (status.signedIn === null) return 'unknown'
  return 'ok'
}

export function AccountDot({ status }: { status: AccountStatus | undefined }): React.JSX.Element {
  const state = accountState(status)
  const title = state === 'out' ? (status?.hasKey === false ? 'No key stored' : 'Signed out') : state === 'unknown' ? "Gloss can't tell whether it's signed in" : 'Ready'
  return <span className="account-dot" data-state={state} title={title} />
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
    <div className="profile-row-wrap" ref={root}>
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
          {state.profiles.map((p) => (
            <button
              key={p.id}
              role="menuitemradio"
              aria-checked={p.id === current.id}
              className="profile-item"
              style={{ ['--pc' as string]: p.color }}
              onMouseEnter={() => setAgent(null)}
              onClick={() => {
                setOpen(false)
                if (p.id !== current.id) props.onSwitch(p.id)
              }}
            >
              <span className="profile-dot" aria-hidden />
              <span className="profile-item-name">{p.name}</span>
              {p.id === current.id && <Check className="profile-check" aria-hidden />}
            </button>
          ))}
          {agents.length > 0 && <hr />}
          {agents.map((id) => (
            <button
              key={id}
              role="menuitem"
              aria-haspopup="menu"
              aria-expanded={agent === id}
              className={agent === id ? 'profile-item agent-row hov' : 'profile-item agent-row'}
              onMouseEnter={(e) => showAccounts(id, e.currentTarget)}
              onClick={(e) => { if (agent === id) setAgent(null); else showAccounts(id, e.currentTarget) }}
            >
              <span className="profile-item-name">{props.agentName(id)}</span>
              <span className="profile-item-right">{active(id)?.name ?? ''}</span>
              <ChevronRight className="profile-chevron" aria-hidden />
            </button>
          ))}
          <hr />
          <button
            role="menuitem"
            className="profile-item"
            onMouseEnter={() => setAgent(null)}
            onClick={() => {
              setOpen(false)
              props.onManage()
            }}
          >
            <Settings className="profile-item-icon" aria-hidden />
            <span className="profile-item-name">Manage…</span>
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
                  setOpen(false)
                  setAgent(null)
                  if (!on) props.onSetActive(current.id, agent, a.id)
                }}
              >
                <AccountDot status={state.status[`${current.id}/${a.id}`]} />
                <span className="profile-item-name">{a.name}</span>
                {on && <Check className="profile-check" aria-hidden />}
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}
