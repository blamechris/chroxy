// Child process for setup-isolated-home.test.js (#9922).
//
// Run as `node --import <tests/_setup.mjs> byok-host-mcp-probe.mjs <cwd>` with
// HOME (and USERPROFILE) pointing at a synthetic "developer home" whose
// `.claude.json` registers a user-scope stdio MCP server. It builds a BYOK
// session the way most tests do (no `mcpConfigPath`), starts it, and reports
// which MCP servers the session loaded and which trust prompts it raised.
//
// The trust gate is answered "deny" at once, so even a regression that does
// load the host server spawns nothing and waits on no timer. No model is
// called: the client is a stub that throws if anything reaches it.
import { homedir } from 'node:os'
import { ClaudeByokSession } from '../../src/byok-session.js'

// setup-isolated-home.test.js reads the line that starts with this prefix.
const REPORT_PREFIX = 'BYOK_HOST_MCP_PROBE_REPORT '

const cwd = process.argv[2]
const trustRequests = []

const session = new ClaudeByokSession({ cwd })
session._permissions.requestMcpTrust = async (server) => {
  trustRequests.push(String(server?.name ?? '<unnamed>'))
  return false
}
session._client = {
  messages: {
    stream() { throw new Error('byok-host-mcp-probe: no model call is expected') },
  },
}

await session.start()
const mcpServers = session.mcpServers.map((s) => s.name)
await session.destroy()

// One line behind a sentinel prefix, so a stray log line on stdout cannot be
// mistaken for (or break the parsing of) the report.
process.stdout.write(`${REPORT_PREFIX}${JSON.stringify({ home: homedir(), mcpServers, trustRequests })}\n`)
