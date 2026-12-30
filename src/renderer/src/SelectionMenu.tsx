import { commandLabel, commandMatches } from './commandBindings'
// The context menu for text selected in a main-view agent message: right-clicking the
// selection, or right-clicking (and dragging over) lines to select them, opens it.
import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { Copy, CornerDownLeft, GitFork, type LucideIcon } from 'lucide-react'
import type { Message } from '@shared/types'
import { rangeToSource } from './selection'
import { renderedText } from './source'
import { useRightButtonLines, visualLineAt } from './lineSelect'
import { modKey } from './shortcuts'
import { menuPosition } from './menuPosition'

export type SourceSelection = { start: number; end: number; text: string }

type Current = SourceSelection & { message: Message }

type Props = {
  /** The element containing the main log; selections elsewhere are ignored. */
  scope: RefObject<HTMLElement | null>
  messages: Message[]
  /** `fork`: the thread runs in a fork of the session (SPEC → Fork threads). */
  onReply(message: Message, selection: SourceSelection, fork: boolean): void
  /** Why the agent can't fork its sessions, if it can't: **Reply - Fork** shows disabled. */
  forkDisabled?: string
}

/** **Reply - Fork**, after Reply: `F`, as `R` replies. */
export function forkItem(disabledReason: string | undefined, run: () => void): MenuItem {
  return { label: 'Reply - Fork', icon: GitFork, keys: commandLabel('fork'), ...(disabledReason ? { disabledReason } : {}), run }
}

/** Whether a key replies to the selection (`R`) or replies in a fork (`F`). */
export function replyKey(e: KeyboardEvent): 'reply' | 'fork' | null {
  return commandMatches(e, 'reply') ? 'reply' : commandMatches(e, 'fork') ? 'fork' : null
}

function isEditable(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable || target.tagName === 'TEXTAREA' || target.tagName === 'INPUT')
  )
}

export type MenuItem = { label: string; icon: LucideIcon; primary?: boolean; separatorBefore?: boolean; keys?: string; disabledReason?: string; run(): void }

/** A menu at the pointer that keeps the selection while choosing; clicks elsewhere, scrolling and Escape close it. */
export function SelectionContextMenu(props: { x: number; y: number; items: MenuItem[]; className?: string; onClose(): void }): React.JSX.Element {
  const { onClose } = props
  const element = useRef<HTMLDivElement>(null)
  const [position, setPosition] = useState({ left: props.x, top: props.y })
  useLayoutEffect(() => {
    const menu = element.current
    if (!menu) return
    const selection = window.getSelection()
    const range = selection && !selection.isCollapsed && selection.rangeCount ? selection.getRangeAt(0) : null
    const rects = [...(range?.getClientRects?.() ?? [])]
    // Keep the rest of the selected paragraph or code row readable too.
    for (const node of range ? [range.startContainer, range.endContainer] : []) {
      const el = node instanceof Element ? node : node.parentElement
      const block = el?.closest('p, pre, li, blockquote, tr')
      if (block) rects.push(block.getBoundingClientRect())
    }
    setPosition(menuPosition(props.x, props.y, menu.offsetWidth, menu.offsetHeight,
      { width: window.innerWidth, height: window.innerHeight, top: document.querySelector('.title-bar')?.getBoundingClientRect().bottom ?? 0 }, rects))
  }, [props.x, props.y, props.items.length])
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('mousedown', onClose)
    window.addEventListener('blur', onClose)
    window.addEventListener('wheel', onClose)
    window.addEventListener('resize', onClose)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', onClose)
      window.removeEventListener('blur', onClose)
      window.removeEventListener('wheel', onClose)
      window.removeEventListener('resize', onClose)
      window.removeEventListener('keydown', onKey)
    }
  }, [onClose])
  return createPortal(
    <div
      ref={element}
      className={`menu file-menu selection-menu${props.className ? ` ${props.className}` : ''}`}
      role="menu"
      style={position}
      onMouseDown={(e) => {
        e.preventDefault()
        e.stopPropagation()
      }}
      onContextMenu={(e) => e.preventDefault()}
    >
      {props.items.map((item) => (
        <Fragment key={item.label}>
          {item.separatorBefore && <hr role="separator" />}
          <button
            className={item.primary ? 'selection-menu-primary' : undefined}
            role="menuitem"
            aria-keyshortcuts={item.disabledReason ? undefined : item.keys}
            aria-disabled={item.disabledReason ? true : undefined}
            title={item.disabledReason}
            onClick={() => {
              if (item.disabledReason) return
              onClose()
              item.run()
            }}
          >
            <item.icon size={16} strokeWidth={1.6} aria-hidden="true" />
            <span>{item.label}</span>
          </button>
        </Fragment>
      ))}
    </div>, document.body
  )
}

export const copySelection = (): void => {
  document.execCommand('copy')
}

/** The agent message a node is in, inside `scope`. */
function agentRoot(node: Node, scope: HTMLElement | null, messages: Message[]): HTMLElement | null {
  const el = node instanceof Element ? node : node.parentElement
  const root = el?.closest<HTMLElement>('[data-message-id]')
  if (!root || !scope?.contains(root)) return null
  return messages.find((m) => m.id === root.dataset.messageId)?.role === 'agent' ? root : null
}

export function SelectionMenu({ scope, messages, onReply, forkDisabled }: Props): React.JSX.Element | null {
  const [menu, setMenu] = useState<{ x: number; y: number; current: Current | null } | null>(null)

  const read = useCallback((): Current | null => {
    const s = window.getSelection()
    if (!s || s.isCollapsed || s.rangeCount === 0) return null
    const range = s.getRangeAt(0)
    const root = agentRoot(range.commonAncestorContainer, scope.current, messages)
    const message = root && messages.find((m) => m.id === root.dataset.messageId)
    if (!root || !message) return null
    const r = rangeToSource(root, range, message.text)
    const text = r ? renderedText(message.text, r.start, r.end) : ''
    return r && text ? { ...r, text, message } : null
  }, [scope, messages])

  const lineAt = useCallback(
    (x: number, y: number) => visualLineAt(x, y, (node) => {
      const el = node instanceof Element ? node : node.parentElement
      const root = el?.closest<HTMLElement>('[data-message-id]')
      return root && scope.current?.contains(root) ? root : null
    }),
    [scope]
  )

  useRightButtonLines({
    scope,
    lineAt,
    onMenu: (x, y, first) => {
      const current = read()
      const selection = window.getSelection()
      if (current || (selection && !selection.isCollapsed && selection.toString().trim())) setMenu({ x, y, current })
      // A line with nothing to quote (a blank line, a button) isn't left selected.
      else if (first) window.getSelection()?.removeAllRanges()
    }
  })

  const reply = useCallback(
    (current: Current, fork = false) => {
      const { message, start, end, text } = current
      window.getSelection()?.removeAllRanges()
      setMenu(null)
      onReply(message, { start, end, text }, fork)
    },
    [onReply]
  )

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const how = replyKey(e)
      if (!how || isEditable(e.target) || (how === 'fork' && forkDisabled)) return
      const current = read()
      if (!current) return
      e.preventDefault()
      reply(current, how === 'fork')
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [read, reply, forkDisabled])

  const close = useCallback(() => setMenu(null), [])
  if (!menu) return null
  const current = menu.current
  return (
    <SelectionContextMenu
      x={menu.x}
      y={menu.y}
      onClose={close}
      items={[
        {
          label: 'Reply to selection', icon: CornerDownLeft, primary: true, keys: commandLabel('reply'),
          disabledReason: current ? undefined : 'Replying requires text from a single agent message.',
          run: () => { if (current) reply(current) }
        },
        forkItem(current ? forkDisabled : 'Replying requires text from a single agent message.', () => { if (current) reply(current, true) }),
        { label: 'Copy', icon: Copy, separatorBefore: true, keys: `${modKey()}+C`, run: copySelection }
      ]}
    />
  )
}
