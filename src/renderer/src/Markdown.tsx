// Renders untrusted agent markdown. No raw HTML (it is shown as text), only
// web/mail links and absolute local file links (opened through the main
// process), and raster images loaded through the main process: local ones, and
// web ones when the Remote images setting is on (the main process decides).
// Code blocks are highlighted and have a copy button.
import { createContext, memo, useContext, useDeferredValue, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import ReactMarkdown, { defaultUrlTransform, type Components } from 'react-markdown'
import { fileLink, isHtmlFile, isMediaFile } from '../../shared/fileLink'
import { imageLink, PRIVATE_NETWORK_IMAGE, WEB_IMAGES_OFF } from '../../shared/imageLink'
import { errorText } from './errors'
import remarkBreaks from 'remark-breaks'
import remarkGfm from 'remark-gfm'
import { listItemSpans, type ListItemSpan } from './anchors'
import { codeColors, useHighlighting } from './highlight'
import { remarkSourceSpans, type Mark } from './sourceSpans'
import { MessageSquare } from 'lucide-react'

type Node = { type: string; children?: Node[] }
type HastNode = { type: string; value?: string; children?: HastNode[] }

function textOf(node: HastNode | undefined): string {
  if (!node) return ''
  if (node.type === 'text') return node.value ?? ''
  return (node.children ?? []).map(textOf).join('')
}

function CodeBlock({ code, children }: { code: string; children: React.ReactNode }): React.JSX.Element {
  const [copied, setCopied] = useState(false)
  return (
    <div className="code-block">
      <pre>{children}</pre>
      <button
        type="button"
        className="copy-code"
        onClick={() => {
          void navigator.clipboard.writeText(code).then(() => {
            setCopied(true)
            setTimeout(() => setCopied(false), 1500)
          })
        }}
      >
        {copied ? 'Copied' : 'Copy'}
      </button>
    </div>
  )
}

/** Turns raw HTML nodes into plain text so they are displayed, not rendered. */
function remarkHtmlAsText() {
  const walk = (node: Node): void => {
    if (node.type === 'html') node.type = 'text'
    node.children?.forEach(walk)
  }
  return (tree: Node) => walk(tree)
}

const SAFE_LINK = /^(https?:|mailto:)/i
const WEB_IMAGE = /^https?:\/\//i

/** Image sources passed to the main process: local paths and web URLs. The <img> only ever gets the data: URL it returns. */
const loadableImage = (src: string): boolean => imageLink(src) !== null || WEB_IMAGE.test(src)

function FileLink({ href, children }: { href: string; children: React.ReactNode }): React.JSX.Element {
  const [error, setError] = useState<string | null>(null)
  const path = fileLink(href)?.path ?? ''
  const action = isHtmlFile(path) ? 'Open in default browser'
    : isMediaFile(path) ? 'Open in default app'
    : 'Open in external editor, or show in folder'
  return (
    <>
      <a href={href} title={`${action}: ${href}`} onClick={(event) => {
        event.preventDefault()
        event.stopPropagation()
        setError(null)
        void window.gloss.openFileLink(href).catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)))
      }}>{children}</a>
      {error && <span role="alert"> Couldn't open file: {error}</span>}
    </>
  )
}

export const MarkdownImageDirectory = createContext<string | undefined>(undefined)

/** Local file links open on this computer; off on a phone, where they show as text (SPEC → Remote and mobile). */
export const LocalFileLinks = createContext(true)

function LinkOrText({ href, children }: { href: string; children: React.ReactNode }): React.JSX.Element {
  return useContext(LocalFileLinks) ? <FileLink href={href}>{children}</FileLink> : <span className="md-link-text" title={href}>{children}</span>
}

/** Counts changes of the Show web images setting, so web images that failed load again once it is turned on. */
let webImagesSetting: boolean | undefined
let webImagesVersion = 0
let watching = false
const webImageListeners = new Set<() => void>()
function watchWebImages(listener: () => void): () => void {
  // window.gloss is fixed in the app; a test's stand-in may come without onEvent.
  if (!watching && typeof window.gloss.onEvent === 'function') {
    watching = true
    window.gloss.onEvent((event) => {
      if (event.type !== 'settings' || event.state.global.remoteImages === webImagesSetting) return
      webImagesSetting = event.state.global.remoteImages
      webImagesVersion++
      webImageListeners.forEach((l) => l())
    })
  }
  webImageListeners.add(listener)
  return () => { webImageListeners.delete(listener) }
}

function LocalImage({ src, alt, title }: { src?: string; alt?: string; title?: string }): React.JSX.Element | null {
  const cwd = useContext(MarkdownImageDirectory)
  const desktop = useContext(LocalFileLinks)
  const [result, setResult] = useState<{ src: string; cwd?: string; data?: string; error?: string } | null>(null)
  const [enableError, setEnableError] = useState<string | null>(null)
  const local = src && loadableImage(src)
  const web = !!src && WEB_IMAGE.test(src)
  const version = useSyncExternalStore(watchWebImages, () => web ? webImagesVersion : 0, () => 0)
  useEffect(() => {
    if (!src || !local) return
    let active = true
    void window.gloss.readMarkdownImage(src, cwd).then(
      (data) => { if (active) setResult({ src, cwd, data }) },
      (error: unknown) => { if (active) setResult({ src, cwd, error: errorText(error) }) }
    )
    return () => { active = false }
  }, [src, cwd, local, version])
  const current = result?.src === src && result?.cwd === cwd ? result : null
  if (current?.data && !current.error) return <img className="md-local-image" src={current.data} alt={alt ?? ''} title={title} onError={() => setResult({ src: src!, cwd, error: 'Image could not be decoded.' })} />
  if (current?.error === PRIVATE_NETWORK_IMAGE) return null
  const label = `[image${alt ? `: ${alt}` : ''}]`
  if (current?.error === WEB_IMAGES_OFF && desktop) {
    return (
      <span className="md-image" title={src}>
        {label}{' '}
        <button type="button" className="link-button" onClick={() => {
          setEnableError(null)
          void window.gloss.settings.update({ global: { remoteImages: true } }).catch((e: unknown) => setEnableError(errorText(e)))
        }}>Show web images</button>
        {enableError && <span role="alert"> {enableError}</span>}
      </span>
    )
  }
  return <span className="md-image" title={current?.error ?? src}>{label}{current?.error && <span role="status"> {current.error}</span>}</span>
}

const baseComponents: Components = {
  a: ({ href, children }) =>
    href && fileLink(href) ? <LinkOrText href={href}>{children}</LinkOrText> : href && SAFE_LINK.test(href) ? (
      <a href={href} target="_blank" rel="noreferrer noopener" title={href}>
        {children}
      </a>
    ) : (
      <span className="md-link-text" title={href}>
        {children}
      </span>
    ),
  img: ({ src, alt, title }) => <LocalImage key={src} src={src} alt={alt} title={title} />,
  // The code's text without a trailing newline (the code node's value).
  pre: ({ node, children }) => <CodeBlock code={textOf(node as HastNode).replace(/\n$/, '')}>{children}</CodeBlock>
}

/** Thread anchors in one agent message: reply affordances, marked selections. */
export type MessageAnchors = {
  /** Replies in the thread on each top-level list item, by item index. */
  replyCount(index: number): number
  activeIndex: number | null
  /** The items whose threads have a running turn. */
  runningIndexes: number[]
  onOpenItem(span: ListItemSpan): void
  /** Selection anchors (and a draft one) to mark. */
  marks: Mark[]
  /** Replies in a thread, by thread id. */
  threadCount(threadId: string): number
  /** The threads with a running turn: the session's, and its fork threads' (SPEC → Fork threads). */
  running: string[]
  onOpenThread(threadId: string): void
}

const replyIcon = <MessageSquare size={12} />

function anchorComponents(spans: ListItemSpan[], anchors: MessageAnchors): Components {
  const byStart = new Map(spans.map((s) => [s.start, s]))
  return {
    ...baseComponents,
    li: ({ node, children }) => {
      const offset = node?.position?.start.offset
      const span = offset === undefined ? undefined : byStart.get(offset)
      if (!span) return <li>{children}</li>
      const count = anchors.replyCount(span.index)
      const active = anchors.activeIndex === span.index
      const running = anchors.runningIndexes.includes(span.index)
      // A thread on a list item (made before threads started only from a selection) has its
      // reply count after the item's last line, like a selection's.
      if (count === 0 && !running && !active) return <li>{children}</li>
      return (
        <li className={`anchor-item${active ? ' active' : ''}`}>
          {children}
          {(count > 0 || running) && (
            <button
              type="button"
              className="anchor-chip item-count"
              aria-label={`${count} ${count === 1 ? 'reply' : 'replies'}`}
              onClick={() => anchors.onOpenItem(span)}
            >
              {running ? <span className="running-dot" aria-label="Running" /> : replyIcon}
              {count}
            </button>
          )}
        </li>
      )
    },
    span: ({ node, className, children, ...props }) => {
      const threadId = (props as Record<string, unknown>)['data-thread'] as string | undefined
      const classes = className?.split(' ') ?? []
      if (threadId && classes.includes('anchor-chip')) {
        const count = anchors.threadCount(threadId)
        return (
          <button
            type="button"
            className="anchor-chip"
            title={typeof props.title === 'string' ? `“${props.title}”` : undefined}
            aria-label={`Open thread, ${count} ${count === 1 ? 'reply' : 'replies'}`}
            onClick={() => anchors.onOpenThread(threadId)}
          >
            {anchors.running.includes(threadId) ? <span className="running-dot" aria-label="Running" /> : replyIcon}
            {count}
          </button>
        )
      }
      if (threadId && classes.includes('anchored')) {
        return (
          <span
            {...props}
            className={className}
            onClick={() => {
              // A click opens the thread; a drag that selects text does not.
              if (window.getSelection()?.isCollapsed !== false) anchors.onOpenThread(threadId)
            }}
          >
            {children}
          </span>
        )
      }
      return (
        <span {...props} className={className}>
          {children}
        </span>
      )
    }
  }
}

type MarkdownProps = { text: string; anchors?: MessageAnchors; breaks?: boolean }
type AnchorState = Pick<MessageAnchors, 'activeIndex' | 'runningIndexes' | 'running' | 'marks'> & {
  itemCounts: [number, number][]
  threadCounts: [string, number][]
}

/** `breaks`: a newline is a line break (the user's messages, typed as chat), not a space. */
export const Markdown = memo(function Markdown({ text, anchors, breaks }: MarkdownProps): React.JSX.Element {
  const version = useHighlighting()
  // Code renders plain first and is colored in a background render, which React can pause:
  // coloring a batch of code-heavy messages at once was a long task (SPEC → Performance).
  const highlight = useDeferredValue(true, false)
  const actions = useRef(anchors)
  actions.current = anchors
  const hasAnchors = anchors !== undefined
  const spans = useMemo(() => hasAnchors ? listItemSpans(text) : [], [text, hasAnchors])
  // Callbacks are fresh as the conversation updates. Only their visible results
  // belong in the parse cache; event handlers always use the latest callbacks.
  const state: AnchorState | null = anchors ? {
    activeIndex: anchors.activeIndex, runningIndexes: anchors.runningIndexes,
    running: anchors.running, marks: anchors.marks,
    itemCounts: spans.map((s) => [s.index, anchors.replyCount(s.index)]),
    threadCounts: [...new Set(anchors.marks.flatMap((m) => m.threadId === null ? [] : [m.threadId]))].map((id) => [id, anchors.threadCount(id)])
  } : null
  const stateKey = JSON.stringify(state)
  const stableAnchors = useMemo((): MessageAnchors | undefined => {
    const snapshot = JSON.parse(stateKey) as AnchorState | null
    if (!snapshot) return undefined
    const items = new Map(snapshot.itemCounts)
    const threads = new Map(snapshot.threadCounts)
    return {
      ...snapshot,
      replyCount: (index) => items.get(index) ?? 0,
      threadCount: (id) => threads.get(id) ?? 0,
      onOpenItem: (span) => actions.current?.onOpenItem(span),
      onOpenThread: (id) => actions.current?.onOpenThread(id)
    }
  }, [stateKey])
  return <ParsedMarkdown text={text} anchors={stableAnchors} breaks={breaks} spans={spans} version={highlight ? version : -1} />
})

const plainCode = (): null => null

/** Retain the parsed React tree until content, annotations or highlighting changes. */
/** `version` -1: plain code, not highlighted yet. */
const ParsedMarkdown = memo(function ParsedMarkdown({ text, anchors, breaks, spans, version }: MarkdownProps & { spans: ListItemSpan[]; version: number }): React.JSX.Element {
  return (
    <div className="md">
      <ReactMarkdown
        urlTransform={(url, key) => key === 'src' ? (loadableImage(url) ? url : '') : fileLink(url) ? url : defaultUrlTransform(url)}
        remarkPlugins={[
          remarkGfm,
          ...(breaks ? [remarkBreaks] : []),
          remarkHtmlAsText,
          [remarkSourceSpans, { marks: anchors?.marks ?? [], colors: version === -1 ? plainCode : codeColors }]
        ]}
        components={anchors ? anchorComponents(spans, anchors) : baseComponents}
      >
        {text}
      </ReactMarkdown>
    </div>
  )
})
