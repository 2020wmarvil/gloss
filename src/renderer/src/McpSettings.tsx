import { useEffect, useRef, useState } from 'react'
import { ChevronRight } from 'lucide-react'
import { mcpError, mcpName, type McpImportPreview, type McpImportSource, type McpServer } from '@shared/mcp'
import { errorText } from './errors'
import { Select } from './Select'

type Props = { servers: McpServer[]; hasLegacy?: boolean; onSave(servers: McpServer[]): Promise<void> }
type Draft = { name: string; type: 'stdio' | 'http' | 'sse'; command: string; args: string; env: string; url: string; headers: string }
const blank: Draft = { name: '', type: 'stdio', command: '', args: '[]', env: '{}', url: '', headers: '{}' }
const pairText = (pairs: { name: string; value: string }[]): string => JSON.stringify(Object.fromEntries(pairs.map((p) => [p.name, p.value])), null, 2)
function readPairs(text: string): { name: string; value: string }[] {
  const value: unknown = JSON.parse(text)
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.values(value).some((v) => typeof v !== 'string')) throw new Error('Use a JSON object with string values for environment variables and headers.')
  return Object.entries(value).map(([name, value]) => ({ name, value: value as string }))
}
function describe(server: McpServer): string {
  if (!('type' in server)) return server.command
  try { const url = new URL(server.url); return `${url.origin}${url.pathname}` } catch { return server.type }
}

/** A profile's MCP servers, as a section of its page in Settings > Profiles (SPEC → Profiles). */
export function McpSettings({ servers, onSave, hasLegacy }: Props): React.JSX.Element {
  const [menu, setMenu] = useState(false)
  const menuAnchor = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    if (!menu) return
    const close = (e: Event): void => { if (!(e.target instanceof Node && menuAnchor.current?.contains(e.target))) setMenu(false) }
    const onKey = (e: KeyboardEvent): void => { if (e.key === 'Escape') setMenu(false) }
    window.addEventListener('mousedown', close)
    window.addEventListener('keydown', onKey)
    return () => { window.removeEventListener('mousedown', close); window.removeEventListener('keydown', onKey) }
  }, [menu])
  const [editor, setEditor] = useState<{ index: number; draft: Draft } | null>(null)
  const [preview, setPreview] = useState<McpImportPreview | null>(null)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [names, setNames] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [status, setStatus] = useState<string | null>(null)
  function reset(): void { setError(null); setStatus(null) }
  async function save(next: McpServer[], message: string): Promise<void> {
    const problem = mcpError(next)
    if (problem) { setError(problem); return }
    setBusy(true); reset()
    try { await onSave(next); setEditor(null); setPreview(null); setStatus(message) }
    catch (err) { setError(errorText(err)) }
    finally { setBusy(false) }
  }
  function edit(index: number): void {
    reset(); setPreview(null)
    const server = servers[index]
    setEditor({ index, draft: !server ? { ...blank } : 'type' in server
      ? { ...blank, name: server.name, type: server.type, url: server.url, headers: pairText(server.headers) }
      : { ...blank, name: server.name, command: server.command, args: JSON.stringify(server.args, null, 2), env: pairText(server.env) } })
  }
  function field(key: keyof Draft, value: string): void {
    setEditor((current) => current && ({ ...current, draft: { ...current.draft, [key]: value } }))
  }
  function saveEditor(): void {
    if (!editor) return
    try {
      const d = editor.draft
      const server: McpServer = d.type === 'stdio'
        ? { name: d.name, command: d.command, args: JSON.parse(d.args) as string[], env: readPairs(d.env) }
        : { name: d.name, type: d.type, url: d.url, headers: readPairs(d.headers) }
      const next = [...servers]
      if (editor.index < 0) next.push(server)
      else next[editor.index] = server
      void save(next, 'Server saved.')
    } catch (err) { setError(errorText(err)) }
  }
  async function discover(source: McpImportSource): Promise<void> {
    setBusy(true); reset(); setEditor(null); setPreview(null)
    try {
      const result = await window.gloss.settings.previewMcpImport(source)
      setPreview(result)
      setNames(Object.fromEntries(result.entries.map((e) => [e.id, e.name])))
      const used = new Set(servers.map((s) => mcpName(s.name)))
      const checked = new Set<string>()
      for (const entry of result.entries) if (entry.server && !used.has(mcpName(entry.name))) {
        used.add(mcpName(entry.name)); checked.add(entry.id)
      }
      setSelected(checked)
    } catch (err) { setError(errorText(err)) }
    finally { setBusy(false) }
  }
  const imports = (preview?.entries ?? []).flatMap((e) => selected.has(e.id) && e.server ? [{ ...e.server, name: names[e.id] ?? e.name }] : [])
  const importProblem = mcpError([...servers, ...imports])
  const pick = (run: () => void) => (): void => { setMenu(false); run() }
  return <section className="pf-sec mcp-settings" aria-label="MCP servers">
    <div className="pf-sechead">
      <h3>MCP servers</h3>
      <span className="pf-pop-anchor" ref={menuAnchor}>
        {hasLegacy
          ? <button className="pf-textbtn" aria-haspopup="menu" aria-expanded={menu} disabled={busy} onClick={() => setMenu((o) => !o)}>Add server</button>
          : <button className="pf-textbtn" disabled={busy} onClick={() => edit(-1)}>Add server</button>}
        {menu && <div className="menu pf-pop mcp-add-menu" role="menu">
          <button role="menuitem" onClick={pick(() => edit(-1))}>New server…</button>
          <button role="menuitem" onClick={pick(() => void discover('gloss'))}>Import old project servers</button>
        </div>}
      </span>
    </div>
    {servers.length > 0 && <div className="pf-group">{servers.map((server, index) => (
      <button key={server.name} className="pf-row" disabled={busy} onClick={() => edit(index)} aria-label={`Edit ${server.name}`}>
        <span className="pf-row-text">
          {server.name}
          <span className="pf-sub mono">{'type' in server ? `${server.type.toUpperCase()} · ` : ''}{describe(server)}</span>
        </span>
        <ChevronRight className="pf-chev" />
      </button>
    ))}</div>}
    {editor && <form className="mcp-editor" onSubmit={(e) => { e.preventDefault(); saveEditor() }}>
      <h4>{editor.index < 0 ? 'Add server' : 'Edit server'}</h4>
      <label>Name<input required value={editor.draft.name} disabled={busy} onChange={(e) => field('name', e.target.value)} autoFocus /></label>
      <label>Transport<Select ariaLabel="Transport" value={editor.draft.type} disabled={busy} onChange={(v) => field('type', v)} options={[{ value: 'stdio', label: 'stdio (local command)' }, { value: 'http', label: 'HTTP' }, { value: 'sse', label: 'SSE (Claude only)' }]} /></label>
      {editor.draft.type === 'stdio' ? <>
        <label>Command<input required value={editor.draft.command} disabled={busy} onChange={(e) => field('command', e.target.value)} placeholder="C:/tools/mcp-server.exe" /></label>
        <label>Arguments (JSON list)<textarea rows={3} value={editor.draft.args} disabled={busy} onChange={(e) => field('args', e.target.value)} /></label>
        <label>Environment variables (JSON object)<textarea rows={3} value={editor.draft.env} disabled={busy} onChange={(e) => field('env', e.target.value)} /></label>
      </> : <>
        <label>URL<input required type="url" value={editor.draft.url} disabled={busy} onChange={(e) => field('url', e.target.value)} placeholder="http://127.0.0.1:8080/mcp" /></label>
        <label>Headers (JSON object)<textarea rows={3} value={editor.draft.headers} disabled={busy} onChange={(e) => field('headers', e.target.value)} /></label>
      </>}
      <div className="mcp-actions">
        <button className="primary" type="submit" disabled={busy}>Save server</button>
        <button className="ghost" type="button" disabled={busy} onClick={() => { setEditor(null); reset() }}>Cancel</button>
        {editor.index >= 0 && <button className="ghost danger mcp-remove" type="button" disabled={busy} aria-label={`Remove ${servers[editor.index]?.name ?? 'server'}`}
          onClick={() => void save(servers.filter((_, i) => i !== editor.index), 'Removed from Gloss. Native settings kept.')}>Remove server</button>}
      </div>
    </form>}
    {preview && <div className="mcp-import-preview">
      <h4>Review import</h4>
      <p className="setting-desc">Copies the selected servers from older Gloss project settings into this profile.</p>
      {preview.entries.length === 0 && <p>No MCP servers found.</p>}
      {preview.problems.map((problem, i) => <p className="settings-problem" key={i}>{problem}</p>)}
      {preview.entries.map((entry) => <div key={entry.id} className="mcp-import-entry">
        <label><input type="checkbox" disabled={busy || !entry.server} checked={selected.has(entry.id)} onChange={(e) => { const next = new Set(selected); if (e.target.checked) next.add(entry.id); else next.delete(entry.id); setSelected(next) }} />{entry.name}</label>
        <p className="muted mono">{entry.source}</p>
        {entry.server && <><p className="mono">{describe(entry.server)}</p><label>Import as<input aria-label={`Import ${entry.name} as (${entry.id})`} disabled={busy} value={names[entry.id] ?? entry.name} onChange={(e) => setNames((old) => ({ ...old, [entry.id]: e.target.value }))} /></label></>}
        {entry.problem && <p className="settings-problem">{entry.problem}</p>}
        {entry.server && servers.some((s) => mcpName(s.name) === mcpName(names[entry.id] ?? entry.name)) && <p className="muted">Name taken. Rename to import another copy.</p>}
        {entry.server && 'type' in entry.server && entry.server.type === 'sse' && <p className="settings-problem">SSE is unsupported by Codex.</p>}
      </div>)}
      {imports.length > 0 && importProblem && <p className="settings-problem">{importProblem}</p>}
      <div className="mcp-actions"><button className="primary" disabled={busy || imports.length === 0 || !!importProblem} onClick={() => void save([...servers, ...imports], `Imported ${imports.length} server${imports.length === 1 ? '' : 's'}.`)}>Import selected ({imports.length})</button><button className="ghost" disabled={busy} onClick={() => { setPreview(null); reset() }}>Cancel import</button></div>
    </div>}
    {busy && <p role="status">Working...</p>}
    {status && <p role="status">{status}</p>}
    {error && <p role="alert" className="settings-problem">{error}</p>}
  </section>
}
