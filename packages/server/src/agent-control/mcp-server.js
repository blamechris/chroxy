#!/usr/bin/env node
/**
 * chroxy-agent-control — stdio MCP server exposing an ORDINARY chroxy session
 * to an external agent harness (Codex, Claude, Gemini, …) as a small set of
 * tools, over the daemon's existing authenticated WebSocket protocol.
 *
 * This is NOT a new control plane: it is a thin MCP adapter over
 * `agent-control/client.js`, which itself is a thin client over the protocol
 * `ws-server.js` already serves. See docs/guides/agent-control.md for the
 * connection to #7823 (durable task/handoff identity), #7437 (universal
 * mailbox) and epic #6691 (in-daemon orchestration) — none of which this file
 * duplicates or supersedes.
 *
 * Usage: `chroxy agent-control --stdio` (see cli/agent-control-cmd.js), which
 * runs this module. Do NOT run it directly for interactive use — like
 * chroxy-channel-server.js, it has no stdio peer unless something (the CLI
 * command, or an MCP host such as Claude Desktop / Codex's own MCP client
 * config) spawns it over stdio. This running session cannot hot-load this
 * MCP server into itself — it must be configured in the HOST's own MCP
 * config and started by that host (see docs/guides/agent-control.md).
 *
 * IMPORTANT: this process's stdout MUST carry ONLY MCP JSON-RPC frames — the
 * SDK's StdioServerTransport owns stdout. Every diagnostic goes to stderr via
 * the client's `log` option (defaults to stderr) or `logToStderr` below.
 * Nothing in this file or in client.js ever calls console.log / process.stdout.write.
 */
import { isServerAssignedMessageId } from '../server-assigned-message-id.js'
import { z } from 'zod'
import { parseArgs } from 'node:util'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { isEntryPoint } from '../utils/is-entry-point.js'
import { getErrorMessage } from '../utils/error-message.js'
import { AgentControlClient, redactPublicText, CLIENT_MESSAGE_ID_PATTERN, RESERVED_CLIENT_MESSAGE_IDS } from './client.js'
import { resolvePrincipalConnectionTarget, principalTargetMessage } from './principal-connection.js'
import { principalFailureMessage } from '../cli/principal-messages.js'
import { PrincipalObserver, publicPage, MAX_WAIT_EVENTS_MS, WAIT_READ_GRACE_MS, MAX_PAGE_LIMIT, MAX_SESSION_IDS, MAX_CURSOR_CHARS } from './principal-observer.js'
import { stalenessWarning } from './build-info.js'
import { resolveConnectionTarget, validateExplicitUrl } from './local-connection.js'

export const SERVER_NAME = 'chroxy-agent-control'
export const SERVER_VERSION = '0.1.0'

// Mutation tools — absent from ListTools AND hard-refused at CallTool time
// when readOnly, so "read-only" is enforced by the dispatch gate, not merely
// by which tools got advertised (an MCP host could in principle call an
// un-advertised tool name).
const MUTATION_TOOL_NAMES = new Set(['chroxy_create_session', 'chroxy_send_input', 'chroxy_interrupt_session', 'chroxy_set_thinking_level', 'chroxy_respond_permission', 'chroxy_set_permission_mode', 'chroxy_close_session'])

function logToStderr(...args) {
  console.error(`[${SERVER_NAME}]`, ...args)
}

// #7969 — one sentence, used by BOTH the fail-fast startup refusal in `main()`
// and the lazy `describeConnectionFailure` case, so the two can never drift.
// It deliberately names neither the URL nor the host nor the token: this module
// never logs the URL, and a refusal line is exactly the kind of text that ends
// up pasted into an issue.
const INSECURE_REMOTE_WS_REFUSAL = 'refusing a remote ws:// endpoint: the bearer token is sent in cleartext in the first auth frame, before any key exchange, so anyone on the network path can read it, and an identity pin cannot protect it (the pin is only checked after the token has gone out). Use a wss:// URL, or pass --allow-insecure-ws to accept that risk on a network you trust.'

function textResult(value) {
  return {
    content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
    ...(value && typeof value === 'object' ? { structuredContent: value } : {}),
  }
}

function errorResult(message, extra = {}) {
  return {
    content: [{ type: 'text', text: JSON.stringify({ error: message, ...extra }, null, 2) }],
    structuredContent: { error: message, ...extra },
    isError: true,
  }
}

/** Bound the whole Watch wait call, including a lazy connection or reconnect. */
async function withPrincipalWaitBudget(args, parentSignal, run) {
  const startedAt = Date.now()
  const controller = new AbortController()
  let timedOut = false
  const failure = () => Object.assign(new Error(timedOut ? 'chroxy_wait_events reached its total time limit.' : 'Request cancelled.'), { code: timedOut ? 'TIMEOUT' : 'CANCELLED' })
  const timer = setTimeout(() => { timedOut = true; controller.abort() }, (args.timeoutMs ?? 30_000) + WAIT_READ_GRACE_MS)
  const relay = () => controller.abort()
  let onAbort
  const aborted = new Promise((resolve, reject) => {
    onAbort = () => reject(failure())
    controller.signal.addEventListener('abort', onAbort, { once: true })
  })
  parentSignal?.addEventListener('abort', relay, { once: true })
  if (parentSignal?.aborted) relay()
  try {
    const work = run({ signal: controller.signal, startedAt })
    return await Promise.race([work, aborted])
  } finally {
    clearTimeout(timer)
    parentSignal?.removeEventListener('abort', relay)
    controller.signal.removeEventListener('abort', onAbort)
  }
}

// Shared across tool schemas.
const SessionId = z.string().min(1).max(256)
const ClientMessageId = z.string()
  .regex(CLIENT_MESSAGE_ID_PATTERN)
  .refine((v) => !RESERVED_CLIENT_MESSAGE_IDS.has(v.toLowerCase()) && !isServerAssignedMessageId(v), { message: 'reserved clientMessageId value' })
// Matches ALLOWED_PERMISSION_MODE_IDS minus 'auto' (see handler-utils.js
// MODE_IDS) — 'auto' is rejected by client.js regardless; enumerating the
// permitted set here gives the MCP host real validation instead of a
// description-only claim.
const PermissionMode = z.enum(['approve', 'acceptEdits', 'plan'])

// Each tool's JSON Schema (advertised in `tools/list`) is DERIVED from its
// zod `argsSchema` via `z.toJSONSchema` — one definition, not two hand-kept
// in sync. `.describe()` on the object and each field supplies what would
// otherwise have lived in a duplicated JSON Schema `description`.
const TOOLS = {
  chroxy_daemon_info: {
    description: 'Safe daemon metadata: server/protocol version, encryption mode, and a bounded capabilities map for the connected chroxy daemon, plus `adapter: { serverVersion, commit, source, staleness }` describing THIS agent-control build (`source`: bundle | checkout | unknown; `staleness`: current | behind | ahead | differs | unknown). A `staleness` other than current/ahead means this adapter may be older than the daemon and miss permission gates or tools — rebuild it. Does not disclose the auth token, connection.json, or any session content.',
    argsSchema: z.object({}).strict(),
    async handler(client) {
      return textResult({ ...client.daemonInfo, adapter: client.adapterInfo })
    },
  },

  chroxy_list_sessions: {
    description: "List the daemon's ordinary chroxy sessions. Each row carries `modelStatus: { requested, observed, unknown, mismatch }` — `observed` is what the daemon actually reports (null means the daemon has not resolved/exposed a model, reported as `unknown: true`, never guessed); `requested` is populated only for sessions this same MCP process created. A busy row (`isBusy: true`) also carries `busyReason`: `'turn'` (the model is working) or `'background-shells'` (the model is idle and only a tracked background shell keeps the row busy; `backgroundShellCount` says how many) — absent on an older daemon.",
    argsSchema: z.object({}).strict(),
    async handler(client) {
      const result = await client.listSessions()
      return textResult(result)
    },
  },

  chroxy_create_session: {
    description: "Create a new ordinary chroxy session. Refuses provider 'user-shell' and any skipPermissions option (out of scope for agent-control — see docs/guides/agent-control.md); always sends skipPermissions:false explicitly regardless of the daemon's own default. The result's `modelStatus` MUST be checked before treating the session as running the requested model — a daemon can silently fall back to a different model (observed in production: an explicit 'claude-sonnet-5' create request booting Opus instead). Do not send an implementation task under an assumed model when `modelStatus.mismatch` or `modelStatus.unknown` is true.",
    argsSchema: z.object({
      name: z.string().min(1).max(200).optional().describe('Display name for the session'),
      cwd: z.string().min(1).max(4096).optional().describe('Working directory (must be within the daemon-allowed cwd roots)'),
      provider: z.string().min(1).max(64).optional().describe("Provider id (e.g. 'claude-sdk', 'codex', 'gemini'). Never 'user-shell'."),
      model: z.string().min(1).max(200).optional().describe('Requested model id. The daemon may resolve a different one — see modelStatus in the result.'),
      permissionMode: PermissionMode.optional().describe("Permission mode. Defaults to 'approve'. Never 'auto' via this tool — that mode requires host-level confirmation this client cannot honestly supply."),
      worktree: z.boolean().optional().describe('Create the session in an isolated git worktree (requires cwd).'),
    }).strict().refine(
      (v) => v.provider === undefined || v.provider.trim() !== 'user-shell',
      { message: "provider 'user-shell' is not permitted through agent-control", path: ['provider'] },
    ),
    async handler(client, args) {
      const result = await client.createSession(args || {})
      return textResult(result)
    },
  },

  chroxy_send_input: {
    description: "Send text input to a session and return the daemon's correlated input_ack VERBATIM (status/delivery/retrySafe/dedupScope). Only a session created by chroxy_create_session in this same MCP-server process can be sent input — a session created elsewhere (one a human is driving, say) is refused with `status: 'rejected', reason: 'not_owned'`, before any network I/O; observing it via chroxy_get_events is unrestricted. `status: 'uncertain'` means no FINAL ack arrived in time or the connection dropped — this is NOT a failure and NOT permission to retry; it means the outcome is unknown. `status: 'blocked'` means this client refused to send because the session's resolved model doesn't verifiably match what was requested at creation (see modelStatus), or because the daemon doesn't advertise input_context_v1 support — re-check with chroxy_list_sessions or pass acknowledgeModelMismatch:true to send anyway. Never infer task completion from this call alone.",
    argsSchema: z.object({
      sessionId: SessionId.describe('Target session id (from chroxy_list_sessions / chroxy_create_session)'),
      data: z.string().min(1).max(200_000).describe('Text to send as user input to the session'),
      clientMessageId: ClientMessageId.optional().describe("Optional: supply your own id (matches /^[A-Za-z0-9_-]{1,128}$/) to make a deliberate retry land on the daemon's dedup path instead of being treated as a brand-new send."),
      acknowledgeModelMismatch: z.boolean().optional().describe('Send even though the model-mismatch/unknown gate would otherwise block this call.'),
    }).strict(),
    async handler(client, args) {
      const ack = await client.sendInput(args.sessionId, args.data, { clientMessageId: args.clientMessageId, acknowledgeModelMismatch: args.acknowledgeModelMismatch })
      return textResult(ack)
    },
  },

  chroxy_set_permission_mode: {
    description: 'Set approve, acceptEdits, or plan on a session created by this MCP process. Returns applied when the daemon confirms its recorded mode, rejected when refused, or uncertain when the reply is lost. Check chroxy_list_sessions before retrying an uncertain result.',
    argsSchema: z.object({ sessionId: SessionId, mode: PermissionMode }).strict(),
    async handler(client, args) {
      return textResult(await client.setPermissionMode(args.sessionId, args.mode))
    },
  },

  chroxy_close_session: {
    description: 'Close an idle session created by this MCP process. The daemon may archive it and remove its worktree. It refuses a running session, the last remaining session, or a worktree with unsaved work. Returns closed when the daemon confirms removal, rejected when refused, or uncertain when the reply is lost. Check chroxy_list_sessions before retrying.',
    argsSchema: z.object({ sessionId: SessionId }).strict(),
    async handler(client, args) {
      return textResult(await client.closeSession(args.sessionId))
    },
  },

  chroxy_get_events: {
    description: "Bounded, cursor-based read of a session's retained event log (aggregated assistant text, tool start/result, permission requests, model/mode changes — never raw PTY output or, by default, thinking text). Pass the `cursor` from a previous call to read only new events. `gap: true` means some events between your cursor and what's returned could not be retained or the cursor named a wrong/future/reset point (see `gapReason`) — not that anything failed. An empty `events` array means no NEW retained events, never 'the agent finished'. `waitMs` (<=30000) long-polls for new events instead of returning immediately.",
    argsSchema: z.object({
      sessionId: SessionId,
      cursor: z.string().min(1).max(2048).optional().describe('Opaque cursor from a previous chroxy_get_events call. Omit to start from the oldest retained event.'),
      limit: z.number().int().min(1).max(200).optional().describe('Max events to return (default 50, max 200).'),
      waitMs: z.number().int().min(0).max(30_000).optional().describe('Long-poll up to this many ms for new events (default 0 = return immediately).'),
    }).strict(),
    async handler(client, args) {
      const result = await client.getEvents(args.sessionId, { cursor: args.cursor, limit: args.limit, waitMs: args.waitMs })
      return textResult(result)
    },
  },

  chroxy_interrupt_session: {
    description: "Best-effort interrupt of a running session (the protocol defines no correlated ack for this). Only a session created by chroxy_create_session in this same MCP-server process can be interrupted — a session created elsewhere is refused with `status: 'rejected', reason: 'not_owned'`, before any network I/O. The result reports what was observed, not a synthesized \"stopped\".",
    argsSchema: z.object({ sessionId: SessionId }).strict(),
    async handler(client, args) {
      const result = await client.interrupt(args.sessionId)
      return textResult(result)
    },
  },

  chroxy_set_thinking_level: {
    description: "Request a thinking/effort level on a running session (the native `set_thinking_level` message; the daemon validates the level against the session's model roster). Only a session created by chroxy_create_session in this same MCP-server process can be changed — a session created elsewhere is refused with `status: 'rejected', reason: 'not_owned'`, before any network I/O. Pass `level: null` to clear the override back to the provider/model default. `status: 'applied'` reports the level the session now says it requested (`level`, always the requested level: a broadcast for a different level is not accepted as confirmation) and `effective` ONLY when the daemon reported one (a string; null means not reported yet; absent means this provider makes no such report) — it does not prove a turn ran at that effort; verify applied effort from the `thinking_level_changed` events in chroxy_get_events (metadata only: level/effective, never thinking text). `status: 'rejected', reason: 'not_applied'` carries the daemon's code/message. `status: 'uncertain'` means no matching reply arrived in time (`lastObservedLevel` shows a different level seen meanwhile) — do not assume either way. `level: null` (clear) is best-effort: any thinking_level_changed for the session confirms it, since a clear names no level to match.",
    argsSchema: z.object({
      sessionId: SessionId,
      level: z.union([z.string().min(1).max(32).regex(/^[A-Za-z0-9_-]+$/), z.null()]).describe("Requested level id (e.g. 'high'), or null to clear the override"),
    }).strict(),
    async handler(client, args) {
      const result = await client.setThinkingLevel(args.sessionId, args.level)
      return textResult(result)
    },
  },

  chroxy_respond_permission: {
    description: "Answer a pending permission request (e.g. a Bash tool-use approval) with 'allow' or 'deny' — NEVER 'allowAlways', which persists a durable project rule and is out of scope here. Only sessions created by chroxy_create_session in this same MCP-server process can be answered (reason 'not_owned' otherwise) — prompts in sessions someone else is driving are left for them. Refuses (before any network I/O) to answer a requestId this MCP process has not itself observed as pending for the given sessionId, via chroxy_get_events' permission_request events — an unknown, already-resolved, or sibling-session requestId is rejected, never guessed at. 'allow' is refused unconditionally (reason 'not_delegable', whatever the floor says) for mcp_spawn (an allow persists a permanent MCP-binary trust grant) and codex's request_permissions (a sandbox-scope escalation) — both require a human. 'allow' is ALSO only ever permitted for an ALLOWLISTED tool (#7975): Read, Write, Edit, NotebookEdit, or codex apply_patch (exactly the tools whose ENTIRE file-selecting input the protected-path floor actually inspects), or a command-style tool (Bash, PowerShell, Monitor, codex shell) when this MCP server was started with --allow-command-approvals — a command-style tool without that flag is refused 'command_approval_disabled'; any other tool (an MCP tool, WebFetch/WebSearch, Task/Agent, codex mcp_elicitation, Glob, Grep, or a future Claude Code tool this client doesn't recognize) is refused 'not_allowlisted', because 'floored: false' on a tool the floor cannot see into at all is not a safety signal — Glob and Grep are refused for this same reason despite carrying a floor-inspected 'path' field: Glob's 'pattern' selects files the floor never inspects, and a Grep with no 'glob' reads every non-ignored file under its 'path', a committed secret included, while the floor sees only the path. For an allowlisted or flagged tool, 'allow' is additionally refused when the observed permission_request was marked floor-forced by the daemon (docs/security/permission-floor.md — a secret read, or a write into .git/ or .claude/, that must go to a human): `floored: true` refuses with reason 'floored', and an ABSENT floored flag (an older daemon that predates this check) refuses with reason 'floor_unknown', fail-closed — only `floored: false` (an ordinary, non-floored prompt) permits 'allow'. 'deny' skips the never-delegable, allowlist, command-approval and floor checks above, but is still subject to the ownership check (reason 'not_owned'). `status: 'uncertain'` on the result means no confirmation arrived in time; do not assume the decision was or was not applied, and do not retry automatically. A resolved result carries the daemon’s recorded decision and decisionMatched. If another client’s different answer won, decisionMatched is false. A matching decision describes the outcome without identifying which client answered. Mapped hook prompts are confirmed like SDK prompts, and the daemon also echoes unmapped legacy resolutions to unbound clients.",
    argsSchema: z.object({
      sessionId: SessionId,
      requestId: z.string().min(1).max(256).describe("The permission request id, from a chroxy_get_events 'permission_request' event."),
      decision: z.enum(['allow', 'deny']),
    }).strict(),
    async handler(client, args) {
      const result = await client.respondPermission(args.sessionId, args.requestId, args.decision)
      return textResult(result)
    },
  },
}

// #9121 (S6 of #9112): the tool set of `--principal` mode. Each handler receives a
// PrincipalObserver, never a raw client, and each is a daemon-side `principal_*` read:
// the daemon decides scope, redaction, bounds, cursors and gaps. There is no mutation
// tool in this table at all; mutation names are ALSO refused at CallTool
// (see `createAgentControlMcpServer`) so an un-advertised call cannot reach anything.
const PrincipalSessionIds = z.array(SessionId.max(128)).min(1).max(MAX_SESSION_IDS)
const PrincipalCursor = z.string().min(1).max(MAX_CURSOR_CHARS)
const PRINCIPAL_TOOLS = {
  chroxy_daemon_info: TOOLS.chroxy_daemon_info,

  chroxy_list_sessions: {
    description: "List the sessions this agent principal is granted (read-only observer mode). Each row is the daemon's bounded snapshot: `status` { isBusy, busyReason, starting } is OBSERVED; `declaredStatus` is what the session's agent said about itself (a claim, never merged with status); `blockers` lists what held the session at `generatedAt` (queued prompts, a pending permission or question, active agents, background shells, …): an observed snapshot, so an empty list means no blocker was seen at that instant, not a guarantee that nothing will act later; `model` { requested, observed }. Sessions outside the grant are not listed. No cwd, history or cost.",
    argsSchema: z.object({
      sessionIds: PrincipalSessionIds.optional().describe('Restrict to these granted session ids. Naming any session that is not granted (or does not exist) refuses the whole call with scope_denied.'),
    }).strict(),
    async handler(observer, args) {
      return textResult(await observer.sessionsSnapshot(args.sessionIds))
    },
  },

  chroxy_get_events: {
    description: "Read one page of a granted session's daemon-side event journal (normalized assistant text, tool start/result, permission requests and resolutions, status changes — never raw terminal bytes or thinking text, and never tool inputs). Pass the `cursor` from the previous result to read only newer events; omit it to start from the oldest retained event. `gap` means events between your cursor and this page could not be served (evicted, journal reset, daemon restart loss, unknown cursor) — not that anything failed. `more: true` means more retained events follow; read again with the new cursor. An empty page means nothing NEW, never 'the agent finished'.",
    argsSchema: z.object({
      sessionId: SessionId.max(128),
      cursor: PrincipalCursor.optional().describe('Opaque cursor from a previous chroxy_get_events / chroxy_wait_events result for this session.'),
      limit: z.number().int().min(1).max(MAX_PAGE_LIMIT).optional().describe(`Max events (default 50, max ${MAX_PAGE_LIMIT}).`),
    }).strict(),
    async handler(observer, args) {
      return textResult(publicPage(await observer.readEvents(args.sessionId, { cursor: args.cursor, limit: args.limit })))
    },
  },

  chroxy_pending_permissions: {
    description: "Snapshot of the permission requests currently waiting for an answer in the granted sessions: tool name, whether the protected-path floor forces it to a human (`floored`), `explicitConsent`, `nonDelegable`, origin and deadline, and a short redacted description only for unfloored requests. Never the tool input. READ ONLY: this mode cannot answer, extend or reroute a request; the person at the session answers it.",
    argsSchema: z.object({
      sessionIds: PrincipalSessionIds.optional().describe('Restrict to these granted session ids (all-or-nothing scope check).'),
    }).strict(),
    async handler(observer, args) {
      return textResult(await observer.pendingPermissions(args.sessionIds))
    },
  },

  chroxy_wait_events: {
    description: `Block until any of the given granted sessions has journal events past its cursor, a gap, or the timeout (max ${MAX_WAIT_EVENTS_MS} ms) — use this instead of polling. Permission requests are journal events, so a session that starts waiting on a permission prompt wakes the call. Returns { events, cursors, gaps, more, timedOut }: \`cursors\` is an array in exactly the shape of the \`cursors\` argument, so pass it back unchanged to continue where this call stopped. \`timedOut: true\` with no events means nothing new arrived, never that the work is done. A gap with \`ended: true\` means the daemon ended that session's subscription (removed, no longer granted, overflow); it is not read again in that call. Unavailable caller-supplied ids are listed in \`unavailable\`, without distinguishing missing from ungranted. Omit sessionIds to watch up to ${MAX_SESSION_IDS} granted sessions, prioritizing previous cursors (\`sessionsTruncated\` says when there were more). The event limit is shared fairly. One wait at a time per connection. The whole call returns within timeoutMs plus about 5 s for final reads and subscription cleanup.`,
    argsSchema: z.object({
      sessionIds: PrincipalSessionIds.optional().describe('Session ids to watch. Missing or ungranted ids are listed as unavailable; visible sessions continue.'),
      cursors: z.array(PrincipalCursor).max(MAX_SESSION_IDS).optional().describe('Cursors from a previous result, at most one per session; a session without one starts from its oldest retained event.'),
      timeoutMs: z.number().int().min(0).max(MAX_WAIT_EVENTS_MS).optional().describe(`How long to wait for something new (default 30000, max ${MAX_WAIT_EVENTS_MS}). 0 reads once without waiting.`),
      limit: z.number().int().min(1).max(MAX_PAGE_LIMIT).optional().describe(`Max events returned across all sessions (default 50, max ${MAX_PAGE_LIMIT}).`),
    }).strict(),
    async handler(observer, args, extra) {
      return textResult(await observer.waitEvents(args, { signal: extra?.signal, startedAt: extra?.startedAt }))
    },
  },
}

// Freeze each tool's derived MCP `definition` (name/description/inputSchema)
// once, at module load — the JSON Schema is pure derivation from argsSchema
// and never changes at runtime, so deriving it per `tools/list` call would
// just be repeated work for the same answer.
for (const [name, tool] of [...Object.entries(TOOLS), ...Object.entries(PRINCIPAL_TOOLS)]) {
  if (tool.definition) continue
  tool.definition = {
    name,
    description: tool.description,
    inputSchema: z.toJSONSchema(tool.argsSchema),
  }
}

/**
 * Lazily owns ONE connected AgentControlClient, reconnecting a fresh client
 * (AgentControlClient is single-use per connection — see client.js doc) on
 * demand if the previous one is not ready. Never auto-retries a MUTATION —
 * this only re-establishes the TRANSPORT; individual tool calls still surface
 * their own uncertain/failed outcomes rather than silently retrying.
 *
 * Concurrency-safe: `get()` may be called by several CallTool dispatches
 * before any of them resolve (an MCP host is free to pipeline requests).
 * Without coordination, each concurrent caller would see `this._client` as
 * not-ready and start its OWN `connect()`, leaving all-but-one connection
 * (and its in-memory event log / model expectations) orphaned. A single
 * shared in-flight promise means every concurrent caller awaits the SAME
 * connect attempt and gets the SAME client.
 */
class ClientManager {
  constructor(connectionOpts, clientOpts = {}) {
    this._connectionOpts = connectionOpts
    this._clientOpts = clientOpts
    this._client = null
    this._connecting = null
    // The RAW client instance currently inside `client.connect()`, tracked
    // separately from `this._client` (which is only set once `connect()`
    // SUCCEEDS) — this is what lets `close()` interrupt an in-flight connect
    // immediately instead of idling for up to `connectTimeoutMs`.
    this._connectingClient = null
    this._lastToken = null
    // Owned by the MANAGER, not any one client instance, and passed into
    // every client it creates — a model expectation recorded by
    // `createSession` must survive a reconnect within this same MCP-server
    // process (the transport dropping has nothing to do with what model a
    // session was created with).
    this._modelExpectations = new Map()
    // Same lifetime, same reason: the sessions this MCP-server process
    // created (and therefore may answer permission prompts for) must not be
    // forgotten because the transport reconnected.
    this._ownedSessions = new Set()
    // Set by `close()`. Once true, `get()` refuses outright and an
    // in-flight `_connect()` self-closes its result instead of storing it —
    // without this, `close()` racing an in-flight connect would return
    // having closed nothing (this._client is still null at that point), and
    // the connect would then resurrect a live client moments later; a
    // subsequent `get()` could reconnect a manager that was told to shut
    // down.
    this._closed = false
    this._stalenessWarned = false
  }

  /** For redacting a resolved token out of error text at the MCP layer too. */
  get lastToken() {
    return this._lastToken
  }

  async get() {
    if (this._closed) {
      throw Object.assign(new Error('ClientManager is closed'), { code: 'MANAGER_CLOSED' })
    }
    if (this._client && this._client.state === 'ready') return this._client
    if (this._connecting) return this._connecting
    this._connecting = this._connect().finally(() => { this._connecting = null })
    return this._connecting
  }

  /**
   * #9121: the PrincipalObserver over the current principal-mode client — one per
   * connection, so its one-wait-at-a-time guard is per connection and a reconnect
   * starts clean. Refuses outright on a manager that is not in principal mode.
   */
  async getObserver() {
    if (this._clientOpts.principal !== true) throw new Error('getObserver() requires principal mode')
    const client = await this.get()
    if (!this._observer || this._observerClient !== client) {
      this._observer = new PrincipalObserver(client)
      this._observerClient = client
    }
    return this._observer
  }

  async _connect() {
    const principal = this._clientOpts.principal === true
    // #9121: principal mode resolves through its own resolver, which reads ONLY the
    // principal token file and reads only address metadata from connection.json, never
    // CHROXY_AGENT_CONTROL_TOKEN; there is no fallback to the primary resolver.
    const target = principal
      ? resolvePrincipalConnectionTarget(this._connectionOpts)
      : resolveConnectionTarget(this._connectionOpts)
    if (!target.ok) {
      throw Object.assign(new Error(principal ? principalTargetMessage(target) : describeConnectionFailure(target.reason)), { code: target.reason })
    }
    this._lastToken = target.token
    const client = new AgentControlClient({
      url: target.url,
      token: target.token,
      principal,
      readOnly: this._clientOpts.readOnly === true || principal,
      identityPublicKey: this._clientOpts.identityPublicKey,
      allowCommandApprovals: this._clientOpts.allowCommandApprovals === true,
      // TEST SEAM ONLY: `undefined` in production (the client then uses the
      // `ws` library). Set solely by a programmatic caller of
      // `createAgentControlMcpServer`; `main()` never passes it, so it cannot
      // be reached from argv or the environment.
      WebSocketImpl: this._clientOpts.WebSocketImpl,
      buildInfo: this._clientOpts.buildInfo,
      modelExpectations: this._modelExpectations,
      ownedSessions: this._ownedSessions,
      log: logToStderr,
    })
    this._connectingClient = client
    try {
      await client.connect()
      if (principal) {
        const reply = await client.request('principal_sessions_snapshot', {}, { replyType: 'principal_sessions_snapshot_result', refusalTypes: ['error', 'session_error'] })
        if (reply.principal?.scope !== 'observe' || !Array.isArray(reply.sessions)) {
          throw Object.assign(new Error('The server did not confirm a Watch sign-in. Agent limits could not be verified.'), { code: 'INVALID_PRINCIPAL_REPLY' })
        }
      }
    } catch (err) {
      // A FAILED connect must not linger as `this._client` — the next
      // `get()` needs to try again, not return a dead/half-open client.
      try { await client.close() } catch { /* already tearing down */ }
      if (principal) throw Object.assign(new Error(err.code === 'RATE_LIMITED' ? err.message : principalFailureMessage(err).message), {
        code: err.code || 'unavailable', ...(err.code === 'RATE_LIMITED' ? { retryAfterMs: err.retryAfterMs } : {}),
      })
      throw err
    } finally {
      this._connectingClient = null
    }
    if (this._closed) {
      // `close()` ran while this connect was in flight — do not resurrect a
      // client after the manager was told to shut down; close what we just
      // opened instead of storing it.
      try { await client.close() } catch { /* already tearing down */ }
      throw Object.assign(new Error('ClientManager was closed while connecting'), { code: 'MANAGER_CLOSED' })
    }
    // A SUPERSEDED client (this._client was set by a still-open call from a
    // previous, now-replaced connection attempt — shouldn't happen given the
    // single in-flight promise above, but closing defensively costs nothing
    // and prevents a leaked socket if that invariant is ever loosened).
    if (this._client && this._client !== client && this._client.state !== 'closed') {
      try { await this._client.close() } catch { /* best effort */ }
    }
    this._client = client
    this._warnIfStale(client)
    return client
  }

  // One line per PROCESS (not per reconnect). Only ever warns: it never
  // refuses to connect or changes a gate. No token, URL, host or path.
  _warnIfStale(client) {
    if (this._stalenessWarned) return
    try {
      const line = stalenessWarning(client.adapterInfo, client.daemonInfo)
      if (line) {
        this._stalenessWarned = true
        logToStderr(line)
      }
    } catch { /* a diagnostic must never break a connect */ }
  }

  async close() {
    this._closed = true
    // Interrupt an in-flight connect IMMEDIATELY, rather than idling until
    // its own `connectTimeoutMs` elapses: closing the raw client's socket
    // makes `client.connect()`'s pending handshake awaits reject right away
    // (see AgentControlClient's `_onSocketClosed` / `_abortHandshakeWaiters`),
    // so the `await this._connecting` below returns promptly instead of
    // after a potentially many-second timeout.
    if (this._connectingClient) {
      try { await this._connectingClient.close() } catch { /* best effort */ }
    }
    // Wait out any in-flight connect — otherwise its client (once
    // `_connect()` finishes moments after this method returns) would never
    // get closed, and would sit there as a live, un-tracked socket. The
    // `_closed` check inside `_connect()` (above) is what makes this await
    // actually terminate the connection rather than just observe it land.
    if (this._connecting) {
      try { await this._connecting } catch { /* connect failed/self-closed on its own */ }
    }
    if (this._client) {
      try { await this._client.close() } catch { /* best effort */ }
      this._client = null
    }
  }
}

function describeConnectionFailure(reason) {
  switch (reason) {
    case 'not_running':
      return 'chroxy daemon is not running locally (no connection.json). Start it with `chroxy start`, or pass --url with CHROXY_AGENT_CONTROL_TOKEN set for a remote daemon.'
    case 'liveness_unverified':
      return 'could not verify that the daemon recorded in connection.json is running: the record has no valid pid, or that pid could not be inspected from here (for example inside a sandbox). Its token was not used, and the record was left in place.'
    case 'no_local_token':
      return 'chroxy daemon is running without an auth token (--no-auth) or the token could not be read locally.'
    case 'remote_requires_token':
      return '--url was given without a token. Set CHROXY_AGENT_CONTROL_TOKEN — there is no --token argv flag (a token in argv is visible in process listings).'
    case 'invalid_url':
    case 'invalid_url_scheme':
      return '--url must be a valid ws:// or wss:// URL.'
    case 'url_contains_credentials':
      return '--url must not embed credentials (ws://token@host/...) — pass the token via CHROXY_AGENT_CONTROL_TOKEN instead.'
    case 'insecure_remote_ws':
      return INSECURE_REMOTE_WS_REFUSAL

    default:
      return `could not resolve a daemon connection (${reason})`
  }
}

/**
 * Build the MCP `Server` with every agent-control tool registered, gated by
 * `readOnly`. Connection is NOT established here — it happens lazily on the
 * first tool call via `ClientManager`, so `chroxy agent-control --stdio` can
 * be spawned by an MCP host before (or independently of) the daemon starting.
 *
 * @param {object} [opts]
 * @param {boolean} [opts.principal] - use a local Watch sign-in; forces readOnly
 * @param {string} [opts.tokenFile] - Watch sign-in file (or CHROXY_AGENT_TOKEN_FILE)
 * @param {string|number} [opts.port] - optional local port for principal mode
 * @param {boolean} [opts.readOnly]
 * @param {string} [opts.url] - explicit remote URL (never inferred)
 * @param {string} [opts.token] - explicit token for a remote URL
 * @param {string} [opts.identityPublicKey] - pin the daemon identity
 * @param {boolean} [opts.allowCommandApprovals] - #7973: let chroxy_respond_permission
 *   approve a command-style tool (Bash/PowerShell/Monitor/codex shell). Default false. See client.js's
 *   respondPermission doc comment.
 * @param {boolean} [opts.allowInsecureWs] - #7969: opt in to a cleartext `ws://`
 *   endpoint on a host that is not loopback (only the boolean `true` counts).
 *   Default false: the first connect then fails with `insecure_remote_ws`.
 * @param {object} [opts.buildInfo] - TEST SEAM: stands in for this adapter's
 *   build identity (`{ commit, serverVersion, source }`). Programmatic only.
 * @param {typeof WebSocket} [opts.WebSocketImpl] - TEST SEAM: a WebSocket
 *   constructor forwarded to `AgentControlClient`, so a test can observe or
 *   fake the transport instead of letting the `ws` library resolve a name and
 *   open a socket. Programmatic only — `main()` does not pass it, and nothing
 *   reads it from argv or the environment.
 * @returns {{ mcp: Server, clientManager: ClientManager }}
 */
export function createAgentControlMcpServer(opts = {}) {
  const principal = opts.principal === true
  const readOnly = opts.readOnly === true || principal
  const clientManager = opts.clientManager || new ClientManager(
    principal ? { explicitUrl: opts.url, tokenFile: opts.tokenFile, port: opts.port }
      : { explicitUrl: opts.url, explicitToken: opts.token, allowInsecureWs: opts.allowInsecureWs === true },
    { readOnly, principal, identityPublicKey: opts.identityPublicKey, allowCommandApprovals: !principal && opts.allowCommandApprovals === true, WebSocketImpl: opts.WebSocketImpl, buildInfo: opts.buildInfo },
  )

  const toolTable = principal ? PRINCIPAL_TOOLS : TOOLS
  const toolNames = Object.keys(toolTable).filter((name) => readOnly ? !MUTATION_TOOL_NAMES.has(name) : true)

  const mcp = new Server(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { capabilities: { tools: {} } },
  )

  mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: toolNames.map((name) => toolTable[name].definition),
  }))

  mcp.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
    const name = req.params.name
    const failure = (message, fields = {}) => errorResult(redactPublicText(message, clientManager.lastToken),
      Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, typeof value === 'string' ? redactPublicText(value, clientManager.lastToken) : value])))
    // Hard gate — independent of what ListTools advertised, and checked BEFORE the
    // tool lookup so it holds in principal mode too, where the mutation tools are not
    // in the table at all. "read-only mode mutation tools must be absent AND
    // unavailable by direct call."
    if (readOnly && MUTATION_TOOL_NAMES.has(name)) {
      return failure(`'${name}' is a mutation tool and this agent-control server is running in ${principal ? '--principal (read-only observer)' : '--read-only'} mode`, { code: 'READ_ONLY_MODE' })
    }
    const tool = Object.hasOwn(toolTable, name) ? toolTable[name] : null
    if (!tool) return failure(principal ? 'unknown tool' : `unknown tool: ${String(name).slice(0, 64)}`)
    // Runtime validation against the BOUNDED zod schema — the JSON Schema in
    // `definition.inputSchema` documents shape to the MCP host, but a
    // description is not a guard; this is the actual enforcement, run
    // before any connect/I/O.
    const parsed = tool.argsSchema.safeParse(req.params.arguments || {})
    if (!parsed.success) {
      if (!principal) return failure(`invalid arguments for '${name}': ${parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')}`, { code: 'INVALID_ARGUMENTS' })
      // An outside agent may have put its own token in an argument: name only what we know.
      const known = new Set(Object.keys(tool.argsSchema.shape))
      const problems = [...new Set(parsed.error.issues.map(i =>
        i.code === 'unrecognized_keys' ? 'unknown argument' : known.has(i.path[0]) ? `invalid ${i.path[0]}` : 'invalid arguments'))]
      return failure(`invalid arguments for '${name}': ${problems.join('; ')}`, { code: 'INVALID_ARGUMENTS' })
    }
    try {
      if (principal && name === 'chroxy_wait_events') {
        return await withPrincipalWaitBudget(parsed.data, extra?.signal, async (waitExtra) => {
          const observer = await clientManager.getObserver()
          if (waitExtra.signal.aborted) throw Object.assign(new Error('Request cancelled.'), { code: 'CANCELLED' })
          return tool.handler(observer, parsed.data, waitExtra)
        })
      }
      const target = principal ? await clientManager.getObserver() : await clientManager.get()
      return await tool.handler(target, parsed.data, extra)
    } catch (err) {
      const detail = principal && ['AUTH_DISABLED', 'auth_disabled', 'agents_off', 'AGENTS_OFF', 'expired', 'EXPIRED', 'connection_limit', 'audit_unavailable', 'NOT_CONNECTED'].includes(err.code) ? principalFailureMessage(err).message : getErrorMessage(err)
      const message = redactPublicText(detail, clientManager.lastToken)
      logToStderr(`tool '${name}' failed:`, message)
      return failure(message, {
        ...(typeof err?.code === 'string' ? { code: err.code } : {}),
        ...(err?.code === 'RATE_LIMITED' && Number.isFinite(err.retryAfterMs) ? { retryAfterMs: err.retryAfterMs } : {}),
      })
    }
  })

  return { mcp, clientManager }
}

export async function main(options) {
  const parsed = options ?? (() => {
    const { values } = parseArgs({
      args: process.argv.slice(2),
      options: {
        stdio: { type: 'boolean' },
        'read-only': { type: 'boolean' },
        url: { type: 'string' },
        'pin-identity': { type: 'string' },
        'allow-command-approvals': { type: 'boolean' },
        'allow-insecure-ws': { type: 'boolean' },
        principal: { type: 'boolean' },
        'token-file': { type: 'string' },
        port: { type: 'string' },
      },
    })
    return {
      principal: values.principal,
      tokenFile: values['token-file'],
      port: values.port,
      readOnly: values['read-only'],
      url: values.url,
      identityPublicKey: values['pin-identity'],
      allowCommandApprovals: values['allow-command-approvals'],
      allowInsecureWs: values['allow-insecure-ws'],
    }
  })()
  if (parsed.principal === true) return mainPrincipal(parsed)
  if (parsed.tokenFile !== undefined || parsed.port !== undefined) {
    logToStderr('--token-file and --port require --principal.')
    process.exitCode = 1
    return
  }
  const readOnly = parsed.readOnly === true
  const url = parsed.url
  const allowCommandApprovals = parsed.allowCommandApprovals === true
  // #7969: argv only — deliberately NO environment-variable equivalent, so a
  // URL configured through CHROXY_AGENT_CONTROL_URL still needs this flag in
  // the arguments that spawn the process.
  const allowInsecureWs = parsed.allowInsecureWs === true
  // `CHROXY_AGENT_CONTROL_URL` selects the explicit (remote) path inside
  // resolveConnectionTarget exactly like `--url` does, so it counts here too.
  const explicitTarget = url || process.env.CHROXY_AGENT_CONTROL_URL

  // #7969: FAIL FAST, before the MCP server exists and before the stdio
  // transport connects. The bearer token goes out in the first `auth` frame,
  // before any key exchange, so over plain ws:// to another host it is readable
  // on the path and no identity pin can protect it. Without this, the refusal
  // would surface only as a tool-call error on the first call — after the host
  // had already registered the server as healthy. One line to stderr, nothing
  // on stdout (that stream is MCP frames only), a non-zero exit. Only THIS
  // refusal is fail-fast; every other `validateExplicitUrl` / resolver failure
  // keeps surfacing lazily, exactly as before. The rule itself is the same
  // `validateExplicitUrl` the resolver calls — there is no second copy of it.
  //
  // `process.exitCode` + return (not a throw): cli.js calls `program.parse()`,
  // not `parseAsync`, so a rejected action promise is an unhandled rejection
  // with a stack trace, and `process.exit()` can truncate a pipe write. Nothing
  // has been started yet — no listeners, no socket, no stdin handle — so
  // returning here lets the process drain stderr and end on its own.
  const urlCheck = explicitTarget ? validateExplicitUrl(explicitTarget, { allowInsecureWs }) : null
  if (urlCheck && !urlCheck.ok && urlCheck.reason === 'insecure_remote_ws') {
    logToStderr(INSECURE_REMOTE_WS_REFUSAL)
    process.exitCode = 1
    return
  }
  // Deliberately NO --token argv flag — argv is visible to every other
  // process on the machine (`ps`), unlike an env var scoped to this
  // process's own environment block. A remote connection's token is read
  // ONLY from CHROXY_AGENT_CONTROL_TOKEN.
  const token = url ? process.env.CHROXY_AGENT_CONTROL_TOKEN : undefined
  const identityPublicKey = parsed.identityPublicKey ?? process.env.CHROXY_AGENT_CONTROL_PIN

  // #7973: a clear, unambiguous operator-facing warning — printed once, at
  // startup, not per-call — whenever this flag widens what an external
  // planner may approve. Still says something useful in --read-only mode,
  // where the flag is a harmless no-op (chroxy_respond_permission is absent
  // and hard-refused entirely), so an operator who passes both doesn't
  // wrongly conclude command approvals are live.
  if (allowCommandApprovals) {
    if (readOnly) {
      logToStderr('--allow-command-approvals has no effect: this server is running --read-only, so chroxy_respond_permission (and every other mutation tool) is absent and hard-refused regardless.')
    } else {
      logToStderr('WARNING: --allow-command-approvals is ENABLED. An external planner connected to this MCP server may approve Bash/PowerShell/Monitor/codex-shell tool calls — arbitrary commands the protected-path floor cannot inspect (e.g. `cat .env` looks like an ordinary, unfloored Bash call). This is off by default; the floored/ownership gates still apply on top. Only enable this for a planner you trust with shell-level authority over this daemon.')
    }
  }

  // #7969: same shape as the --allow-command-approvals notice above — a loud
  // one-time WARNING when the flag is actually admitting something, and a plain
  // "has no effect" when it is moot, so an operator who passes it needlessly
  // does not conclude cleartext transport is in play. "Moot" means the gate
  // would never have refused this target: no explicit target at all, or one
  // that validates with `insecureRemoteWs` false. A target that fails
  // validation for ANOTHER reason (`invalid_url`, a bad scheme, embedded
  // credentials) is neither: the flag's relevance is unknown until the URL is
  // fixed, so say nothing about it — the lazy path reports the real problem on
  // the first tool call, exactly when it always did.
  if (allowInsecureWs) {
    if (urlCheck?.ok && urlCheck.insecureRemoteWs) {
      logToStderr('WARNING: --allow-insecure-ws is ENABLED and the target is a ws:// endpoint on another host. The bearer token will travel in cleartext in the first auth frame, before any key exchange, so anyone on the network path can read it; an identity pin does not protect it. Only use this on a network you trust, or switch to wss://.')
    } else if (!urlCheck || urlCheck.ok) {
      logToStderr('--allow-insecure-ws has no effect: the target is not a remote ws:// URL (the local default, a loopback ws:// URL and any wss:// URL are never refused).')
    }
  }

  logToStderr('NOTICE: agent-control uses the host token. Use --principal --token-file <path> for a Watch sign-in.')

  const { mcp, clientManager } = createAgentControlMcpServer({ readOnly, url, token, identityPublicKey, allowCommandApprovals, allowInsecureWs })
  await serveStdio(mcp, clientManager, `ready (readOnly=${readOnly}, target=${explicitTarget ? 'remote' : 'local'})`)
}

/**
 * #9121: `--principal` startup. Fails fast (one stderr line, exitCode 1, nothing on
 * stdout, nothing started) when arguments or the token file are unsafe or malformed.
 * Daemon availability is checked lazily on each call, so the host may start first.
 * The check is the same resolver every
 * connect uses. The token it reads is not kept here: each connect re-reads the file,
 * so a rotated token takes effect on the next reconnect.
 */
async function mainPrincipal(parsed) {
  const url = parsed.url
  const identityPublicKey = parsed.identityPublicKey ?? process.env.CHROXY_AGENT_CONTROL_PIN
  const check = resolvePrincipalConnectionTarget({ explicitUrl: url, tokenFile: parsed.tokenFile, port: parsed.port })
  if (!check.ok && !['not_running', 'liveness_unverified', 'missing_port', 'TOKEN_FILE_MISSING'].includes(check.reason)) {
    logToStderr(`refusing to start in --principal mode: ${principalTargetMessage(check)}`)
    process.exitCode = 1
    return
  }
  if (parsed.allowCommandApprovals === true) {
    logToStderr('--allow-command-approvals has no effect: --principal mode is read-only, so chroxy_respond_permission (and every other mutation tool) is absent and hard-refused.')
  }
  if (parsed.allowInsecureWs === true) {
    logToStderr('--allow-insecure-ws has no effect: --principal mode connects only to a loopback daemon URL.')
  }
  const { mcp, clientManager } = createAgentControlMcpServer({ principal: true, tokenFile: parsed.tokenFile, port: parsed.port, identityPublicKey })
  await serveStdio(mcp, clientManager, 'ready (principal=true, readOnly=true, target=local)')
}

async function serveStdio(mcp, clientManager, readyLine) {
  let shuttingDown = false
  const shutdown = async (signal) => {
    if (shuttingDown) return
    shuttingDown = true
    logToStderr(`shutting down (${signal})`)
    await clientManager.close()
    process.exit(0)
  }
  // The MCP host normally tears this process down by closing stdin (the
  // transport's 'close' fires) or sending a signal — either way, the
  // underlying WS socket and any in-flight `getEvents` long-poll must be
  // closed explicitly, or the process can linger on an open timer/socket
  // after its stdio peer is gone.
  process.stdin.on('end', () => { shutdown('stdin-eof') })
  process.on('SIGTERM', () => { shutdown('SIGTERM') })
  process.on('SIGINT', () => { shutdown('SIGINT') })

  await mcp.connect(new StdioServerTransport())
  // Deliberately never logs the URL itself — even a validated ws(s):// URL
  // with no embedded credentials is still connection metadata this process
  // doesn't need to put in a log stream; "remote" vs "local" is all a reader
  // needs to know which path was taken.
  // That holds for a FAILED dial too (#8218): the socket error that reaches
  // stderr or an MCP tool result is built by client.js's `describeSocketError`
  // from the error CODE alone (for example ECONNREFUSED) and whether it
  // happened while connecting or after the socket was open. Node's own message
  // names the host and port, so it is never forwarded. Not covered: text the
  // DAEMON itself sends (an auth_fail reason, a close reason) is passed through
  // token/secret redaction only, and the daemon does not know this client's URL.
  logToStderr(readyLine)
}

const isDirectRun = isEntryPoint(import.meta.url)
if (isDirectRun) {
  main().catch((err) => {
    logToStderr('fatal:', getErrorMessage(err))
    process.exit(1)
  })
}
