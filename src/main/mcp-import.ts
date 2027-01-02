import type { McpImportPreview, McpImportSource } from '../shared/mcp'
import type { ProjectSettings } from '../shared/settings'

type Options = { legacy?: Record<string, ProjectSettings> }

/**
 * Lists the MCP servers older Gloss versions kept per project, so they can be copied into a
 * profile's list. Read-only: saving a selection is an ordinary settings update. Gloss doesn't
 * import servers from the agents' own config files.
 */
export function previewMcpImport(_source: McpImportSource, options: Options = {}): McpImportPreview {
  const result: McpImportPreview = { entries: [], problems: [] }
  for (const [project, config] of Object.entries(options.legacy ?? {})) {
    for (const server of config.mcpServers ?? []) result.entries.push({ id: String(result.entries.length), name: server.name, source: project, server })
  }
  return result
}
