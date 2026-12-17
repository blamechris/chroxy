// A stand-in `claude` for the Agent SDK (#9747). It speaks just enough
// stream-json for one turn and records what a real one could see: its
// environment, its argv, and whatever arrived on the key pipe. It picks its
// credential the way Claude Code does: the piped key, then an environment key,
// then an OAuth token, then the saved login.
import { appendFileSync, readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const out = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`)
const fd = process.env.CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR
const piped = fd && process.env.FAKE_IGNORE_KEY_FD !== '1' ? readFileSync(Number(fd), 'utf8') : null
const apiKeySource = piped || process.env.ANTHROPIC_API_KEY ? 'ANTHROPIC_API_KEY' : undefined
const record = (event, extra = {}) => appendFileSync(process.env.FAKE_CLAUDE_LOG, `${JSON.stringify({
  event, tag: process.env.FAKE_TAG || null, piped, env: { ...process.env }, argv: process.argv.slice(2), ...extra,
})}\n`)
record('start')

createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.type === 'control_request') {
    if (msg.request.subtype === 'initialize' && process.env.FAKE_SILENT_INIT === '1') return
    const response = msg.request.subtype === 'initialize'
      ? { commands: [], agents: [], models: [], output_style: 'default', available_output_styles: [], account: { tokenSource: 'none', apiKeySource, apiProvider: 'firstParty' } }
      : {}
    out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response } })
    return
  }
  if (msg.type !== 'user') return
  record('prompt')
  const session_id = '00000000-0000-4000-8000-000000000001'
  out({ type: 'system', subtype: 'init', session_id, model: 'claude-x', tools: [], mcp_servers: [], apiKeySource: apiKeySource ?? 'none', permissionMode: 'default', uuid: 'u1' })
  out({ type: 'result', subtype: 'success', is_error: false, session_id, total_cost_usd: 0.01, duration_ms: 1, duration_api_ms: 1, num_turns: 1, result: 'ok', usage: { input_tokens: 1, output_tokens: 1 }, uuid: 'u2' })
}).on('close', () => process.exit(0))
