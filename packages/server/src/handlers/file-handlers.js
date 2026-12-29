import { sessionRunsIsolated } from '../session-isolation.js'
/**
 * File operations and git command handlers.
 *
 * Handles: list_directory, check_git_repo, browse_files, list_files, read_file, write_file,
 *          get_diff, git_status, git_branches, git_stage, git_unstage,
 *          git_commit, git_create_pr, list_slash_commands, list_agents, get_agent_detail,
 *          mcp_resource_read
 */
import { resolveSession, sendError } from '../handler-utils.js'
import { authorizedFor } from '../connection-authority.js'
import { loggerForSession } from '../logger.js'
import { isBoundClient } from '../environments/authority.js'
import { buildAgentDetailReply } from '../ws-file-ops/agent-detail-reply.js'
import { readListedMcpResource } from '../mcp-resource-read.js'

/**
 * #6541 — file/git MUTATION gate: reject pairing-bound (share-a-session) tokens.
 *
 * The write / git-mutation handlers were path-confined (`validatePathWithinCwd`)
 * but otherwise ungated — any authenticated client, INCLUDING a pairing-bound
 * (share-a-session) token, could overwrite files or mutate git state in the
 * session's cwd. A bound token is scoped to observe/collaborate on ONE session,
 * not to mutate the host filesystem; letting it write is the same class of
 * integrity risk the auto-mode / permission-rules / credential-write gates
 * already close (docs/security/bearer-token-authority.md §"Host-level writes a
 * bound token must NOT reach").
 *
 * Only BOUND tokens are rejected. The primary API token and the main mobile
 * app's UNBOUND linking-mode token (WsServer passes `null` binding, so linking
 * tokens behave like the primary token) still write — so the existing authorized
 * FileEditor is unaffected. This is client-write-authority, NOT `features.ide`
 * (that gates the new editable-diff affordances, #6542–#6544).
 *
 * @returns {boolean} true if the caller was rejected (handler must return).
 */
function rejectMutationIfBound(ws, client, msg, ctx, op) {
  if (client?.boundSessionId) {
    loggerForSession('ws', client.boundSessionId).warn(
      `Client ${client.id} (bound to ${client.boundSessionId}) attempted ${op} — rejected (bound tokens cannot mutate files/git)`,
    )
    sendError(
      ws,
      msg?.requestId,
      'FILE_MUTATION_FORBIDDEN_BOUND_CLIENT',
      'Pairing-issued session tokens cannot modify files or git state — this requires a host-level (unbound) client, such as the primary token or the app\'s own device.',
      undefined,
      ctx,
    )
    return true
  }
  return false
}

function handleListDirectory(ws, client, msg, ctx) {
  // Unbound (host-level) clients browse what New Session accepts. Bound clients
  // are denied this message before dispatch (bound-client-policy.js); the
  // $HOME-only branch in browser.js isBrowsable is a second layer.
  ctx.services.fileOps.listDirectory(ws, msg.path, {
    config: ctx.services.config,
    bound: isBoundClient(client),
    requestId: msg.requestId,
  })
}

/**
 * #8972 — the New Session dialog's git-repo probe. A bound (share-a-session)
 * token cannot create sessions (docs/security/bearer-token-authority.md §4), so
 * it has no use for this query and must not be able to ask the host about
 * arbitrary directories. Refused FIRST, before any path resolution or
 * filesystem access, with the same `isGitRepo: null` ("cannot tell") reply
 * every other non-answer gets, so the refusal is not distinguishable. Uses the
 * fail-safe `isBoundClient` (`boundSessionId == null` is the only unbound
 * case — never a truthy check, which would treat '' as unbound).
 */
function handleCheckGitRepo(ws, client, msg, ctx) {
  if (isBoundClient(client)) {
    ctx.services.fileOps.refuseGitRepoCheck(ws, msg.path, msg.requestId)
    return
  }
  ctx.services.fileOps.checkGitRepo(ws, msg.path, msg.requestId, {
    config: ctx.services.config,
    bound: false,
    isolated: sessionRunsIsolated(resolveSession(ctx, msg, client)),
  })
}

function handleBrowseFiles(ws, client, msg, ctx) {
  const entry = resolveSession(ctx, msg, client)
  ctx.services.fileOps.browseFiles(ws, msg.path, entry?.cwd || null)
}

function handleListFiles(ws, client, msg, ctx) {
  const sid = msg.sessionId || client.activeSessionId
  const entry = resolveSession(ctx, msg, client)
  // #6823: BYOK sessions surface their connected MCP servers' resources in the
  // same `@`-picker data source. Other providers return no resources here.
  const mcpResources = typeof entry?.session?.getMcpResources === 'function'
    ? entry.session.getMcpResources()
    : []
  ctx.services.fileOps.listFiles(ws, entry?.cwd || null, msg.query || null, sid, mcpResources)
}

function handleReadFile(ws, client, msg, ctx) {
  const entry = resolveSession(ctx, msg, client)
  // #6502 — forward the optional request nonce so the file_content reply echoes
  // it, letting the dashboard drop superseded replies without path-matching.
  ctx.services.fileOps.readFile(ws, msg.path, entry?.cwd || null, msg.requestId)
}

function handleWriteFile(ws, client, msg, ctx) {
  if (rejectMutationIfBound(ws, client, msg, ctx, 'write_file')) return
  const entry = resolveSession(ctx, msg, client)
  ctx.services.fileOps.writeFile(ws, msg.path, msg.content, entry?.cwd || null, authorizedFor(ctx, client), {
    confirmProtected: msg.confirmProtected === true,
  })
}

function handleAppendMemory(ws, client, msg, ctx) {
  // #6861 — `#`-prefix composer quick-append. Same mutation gate as write_file:
  // a bound (share-a-session) token cannot append to the host's CLAUDE.md.
  if (rejectMutationIfBound(ws, client, msg, ctx, 'append_memory')) return
  const entry = resolveSession(ctx, msg, client)
  ctx.services.fileOps.appendMemory(ws, msg.text, entry?.cwd || null, authorizedFor(ctx, client), {
    confirmProtected: msg.confirmProtected === true,
  })
}

function handleMemoryRead(ws, client, msg, ctx) {
  // #6864 (epic #6760) — server read of the effective merged CLAUDE.md memory
  // stack (global/project/local + @imports) plus the auto-generated
  // MEMORY.md descriptor. Read-only: no mutation gate needed (a bound/
  // share-a-session client may read memory, matching read_file/get_diff).
  const entry = resolveSession(ctx, msg, client)
  ctx.services.fileOps.readMemory(ws, entry?.cwd || null, msg.requestId, { confineToProject: isBoundClient(client) })
}

function gitWorktreeOptions(entry, client) {
  return {
    confineToCwd: isBoundClient(client),
    isolated: sessionRunsIsolated(entry),
    ...(entry?.worktreePath ? { worktreeRoot: entry.worktreePath } : {}),
  }
}

function handleGetDiff(ws, client, msg, ctx) {
  const entry = resolveSession(ctx, msg, client)
  ctx.services.fileOps.getDiff(ws, msg.base, entry?.cwd || null, gitWorktreeOptions(entry, client))
}

function handleGitStatus(ws, client, msg, ctx) {
  const entry = resolveSession(ctx, msg, client)
  ctx.services.fileOps.gitStatus(ws, entry?.cwd || null, gitWorktreeOptions(entry, client))
}

function handleGitBranches(ws, client, msg, ctx) {
  const entry = resolveSession(ctx, msg, client)
  ctx.services.fileOps.gitBranches(ws, entry?.cwd || null, gitWorktreeOptions(entry, client))
}

function handleGitStage(ws, client, msg, ctx) {
  if (rejectMutationIfBound(ws, client, msg, ctx, 'git_stage')) return
  const entry = resolveSession(ctx, msg, client)
  ctx.services.fileOps.gitStage(ws, msg.files, entry?.cwd || null, authorizedFor(ctx, client), gitWorktreeOptions(entry, client))
}

function handleGitUnstage(ws, client, msg, ctx) {
  if (rejectMutationIfBound(ws, client, msg, ctx, 'git_unstage')) return
  const entry = resolveSession(ctx, msg, client)
  ctx.services.fileOps.gitUnstage(ws, msg.files, entry?.cwd || null, authorizedFor(ctx, client), gitWorktreeOptions(entry, client))
}

function handleGitCommit(ws, client, msg, ctx) {
  if (rejectMutationIfBound(ws, client, msg, ctx, 'git_commit')) return
  const entry = resolveSession(ctx, msg, client)
  ctx.services.fileOps.gitCommit(ws, msg.message, entry?.cwd || null, authorizedFor(ctx, client), gitWorktreeOptions(entry, client))
}

function handleGitCreatePr(ws, client, msg, ctx) {
  // #6876 — same pairing-bound mutation gate as stage/commit: opening a PR
  // pushes a branch + creates a remote PR, a host-level side effect a bound
  // (share-a-session) token must not reach.
  if (rejectMutationIfBound(ws, client, msg, ctx, 'git_create_pr')) return
  const entry = resolveSession(ctx, msg, client)
  ctx.services.fileOps.gitCreatePR(
    ws,
    { title: msg.title, body: msg.body, base: msg.base, draft: msg.draft },
    entry?.cwd || null,
    authorizedFor(ctx, client),
    gitWorktreeOptions(entry, client),
  )
}

function handleListSlashCommands(ws, client, msg, ctx) {
  const sid = msg.sessionId || client.activeSessionId
  const entry = resolveSession(ctx, msg, client)
  // A session-scoped connection is shown its own session's catalog or nothing:
  // with no resolved session the listing would fall back to the host's
  // user-level commands.
  if (isBoundClient(client) && !entry) {
    ctx.transport.send(ws, { type: 'slash_commands', commands: [], ...(sid ? { sessionId: sid } : {}) })
    return
  }
  // #3856: pass the session's provider so listSlashCommands can merge in
  // provider-specific built-ins (`/clear`, `/compact`, `/model`, etc.).
  // Falls back to null in legacy single-cliSession mode — built-ins simply
  // don't surface there (safe default; project/user .md skills still work).
  const provider = entry?.provider || null
  // #6823: merge the session's MCP-server prompts (`/mcp__<server>__<prompt>`)
  // into the slash-command surface. Only BYOK sessions expose the accessor;
  // other providers fall back to an empty list.
  const mcpPrompts = typeof entry?.session?.getMcpPromptCommands === 'function'
    ? entry.session.getMcpPromptCommands()
    : []
  ctx.services.fileOps.listSlashCommands(ws, entry?.cwd || null, sid, provider, mcpPrompts, { projectOnly: isBoundClient(client) })
}

function handleListAgents(ws, client, msg, ctx) {
  const sid = msg.sessionId || client.activeSessionId
  const entry = resolveSession(ctx, msg, client)
  // As for slash commands: nothing without a resolved session.
  if (isBoundClient(client) && !entry) {
    ctx.transport.send(ws, { type: 'agent_list', agents: [], ...(sid ? { sessionId: sid } : {}) })
    return
  }
  const opts = { ...(ctx.runtime.userAgentsDirs ? { userAgentsDirs: ctx.runtime.userAgentsDirs } : {}), projectOnly: isBoundClient(client) }
  ctx.services.fileOps.listAgents(ws, entry?.cwd || null, sid, opts)
}

// #6777: one custom agent's definition. Authorised exactly as `list_agents` is:
// the same session resolution, the same project-only confinement for a
// session-scoped connection, and nothing at all without a resolved session. The
// agent is picked from the listing that request makes, so the client's name and
// source select an entry and never form a path.
function handleGetAgentDetail(ws, client, msg, ctx) {
  const sid = msg.sessionId || client.activeSessionId
  const entry = resolveSession(ctx, msg, client)
  if (isBoundClient(client) && !entry) {
    ctx.transport.send(ws, buildAgentDetailReply(msg, sid, { error: 'not_found' }))
    return
  }
  const opts = { ...(ctx.runtime.userAgentsDirs ? { userAgentsDirs: ctx.runtime.userAgentsDirs } : {}), projectOnly: isBoundClient(client) }
  ctx.services.fileOps.getAgentDetail(ws, entry?.cwd || null, sid, { name: msg.name, source: msg.source, requestId: msg.requestId }, opts)
}

/** A client that can take the `mcp_resource_content` reply says so in its `auth` capabilities (#6975). */
const CAPABILITY_MCP_RESOURCE_READ = 'mcp_resource_read_v1'

/**
 * #6975 — read one MCP resource the session offers, for the `@`-picker.
 *
 * Authority: the same own-session rule as `set_mcp_server_enabled`. `resolveSession`
 * resolves only the connection's own session for a session-scoped (pairing-bound)
 * token, so a bound token naming another session gets the same `session_not_found`
 * refusal a missing session gets: no signal about which sessions exist. The read
 * itself is confined to a (server, uri) pair the session's own listing offers
 * (`readListedMcpResource`), so it is no route to an arbitrary URI.
 *
 * A client that did not advertise `mcp_resource_read_v1` is answered with an
 * `error` frame carrying its `requestId` and is never sent the reply type, so an
 * older client never receives a frame it cannot parse. Every other outcome, success
 * or refusal, is one `mcp_resource_content` frame echoing the request.
 */
async function handleMcpResourceRead(ws, client, msg, ctx) {
  const requestId = typeof msg?.requestId === 'string' ? msg.requestId : ''
  if (client?.clientCapabilities?.has?.(CAPABILITY_MCP_RESOURCE_READ) !== true) {
    sendError(ws, requestId || undefined, 'MCP_RESOURCE_CLIENT_UNSUPPORTED',
      'This client cannot receive MCP resource content.', undefined, ctx)
    return
  }
  const server = typeof msg?.server === 'string' ? msg.server : ''
  const uri = typeof msg?.uri === 'string' ? msg.uri : ''
  const reply = (fields) => ctx.transport.send(ws, { type: 'mcp_resource_content', requestId, server, uri, ...fields })

  const entry = resolveSession(ctx, msg, client)
  if (!entry?.session) {
    reply({ text: null, error: 'No active session.', code: 'session_not_found' })
    return
  }
  const sessionId = msg.sessionId || client.activeSessionId
  const result = await readListedMcpResource(entry.session, { server, uri })
  if (!result.ok) {
    reply({ ...(sessionId ? { sessionId } : {}), text: null, error: result.error, code: result.code })
    return
  }
  reply({
    ...(sessionId ? { sessionId } : {}),
    text: result.text,
    ...(result.mimeType ? { mimeType: result.mimeType } : {}),
    ...(result.omittedBinaryParts > 0 ? { omittedBinaryParts: result.omittedBinaryParts } : {}),
    error: null,
  })
}

export const fileHandlers = {
  list_directory: handleListDirectory,
  check_git_repo: handleCheckGitRepo,
  browse_files: handleBrowseFiles,
  list_files: handleListFiles,
  read_file: handleReadFile,
  write_file: handleWriteFile,
  append_memory: handleAppendMemory,
  memory_read: handleMemoryRead,
  get_diff: handleGetDiff,
  git_status: handleGitStatus,
  git_branches: handleGitBranches,
  git_stage: handleGitStage,
  git_unstage: handleGitUnstage,
  git_commit: handleGitCommit,
  git_create_pr: handleGitCreatePr,
  list_slash_commands: handleListSlashCommands,
  list_agents: handleListAgents,
  get_agent_detail: handleGetAgentDetail,
  mcp_resource_read: handleMcpResourceRead,
}
