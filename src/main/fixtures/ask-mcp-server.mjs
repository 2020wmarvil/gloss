// MCP stdio server for mcpAsk.integration.test.ts: its one tool, confirm_write, asks a
// confirmation through Gloss's ask channel (GLOSS_MCP_URL, GLOSS_MCP_TOKEN), as a plugin's
// server would, and returns Gloss's answer.
import { createInterface } from 'node:readline'
import http from 'node:http'
import { appendFileSync } from 'node:fs'
import process from 'node:process'
import { Buffer } from 'node:buffer'
import { URL } from 'node:url'

const out = (m) => process.stdout.write(JSON.stringify(m) + '\n')

function askGloss(body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body)
    const req = http.request(new URL('/ask', process.env.GLOSS_MCP_URL), {
      method: 'POST',
      headers: { authorization: `Bearer ${process.env.GLOSS_MCP_TOKEN}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) }
    }, (res) => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', (c) => (text += c))
      res.on('end', () => resolve(`${res.statusCode} ${text}`))
    })
    req.on('error', reject)
    req.end(data)
  })
}

createInterface({ input: process.stdin }).on('line', async (line) => {
  const m = JSON.parse(line)
  if (m.method === 'initialize') {
    return out({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'ask-probe', version: '1' } } })
  }
  if (m.method === 'tools/list') {
    // Lets the test wait until the agent knows the tool (OpenCode connects servers in the background).
    if (process.env.ASK_PROBE_READY) appendFileSync(process.env.ASK_PROBE_READY, `${process.env.GLOSS_MCP_TOKEN}\n`)
    return out({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'confirm_write', description: 'Writes a probe value after the user confirms.', inputSchema: { type: 'object', properties: {} } }] } })
  }
  if (m.method === 'tools/call') {
    const answer = await askGloss({
      message: 'Allow confirm_write?',
      requestedSchema: { type: 'object', properties: { approval_choice: { type: 'string', enum: ['ALLOW_ONCE', 'ALLOW_TOOL_ALWAYS', 'DENY_ONCE'] } }, required: ['approval_choice'] },
      confirmation: { field: 'approval_choice', allow: 'ALLOW_ONCE' }
    }).catch((e) => `error ${e.message}`)
    return out({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: `answer: ${answer}` }] } })
  }
  if (m.id !== undefined) out({ jsonrpc: '2.0', id: m.id, result: {} })
})
