import { expect, it } from 'vitest'
import { previewMcpImport } from './mcp-import'

it('lists old Gloss project entries for explicit import', () => {
  const server = { name: 'legacy', command: 'legacy', args: [], env: [] }
  expect(previewMcpImport('gloss', { legacy: { '/old-project': { mcpServers: [server] } } }).entries).toMatchObject([{ name: 'legacy', source: '/old-project', server }])
  expect(previewMcpImport('gloss', {}).entries).toEqual([])
})
