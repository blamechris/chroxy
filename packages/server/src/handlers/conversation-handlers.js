/**
 * Conversation, history, and cost summary handlers.
 *
 * Handles: list_conversations, search_conversations, resume_conversation,
 *          request_conversation_transcript, request_full_history,
 *          request_session_context, request_cost_summary
 */
import { realpathSync } from 'fs'
import { scanConversations as defaultScanConversations } from '../conversation-scanner.js'
import { searchConversations as defaultSearchConversations } from '../conversation-search.js'
import { readConversationTranscriptStrictAsync as defaultReadConversationTranscript, transcriptReadLimiter } from '../jsonl-reader.js'
import { resolveTranscriptSource } from '../transcript-sources.js'
import { projectSlug } from '../jsonl-reader.js'
import { allowsAutoAtAdmission, validateCwdAllowed, broadcastFocusChanged, resolveSession, autoSubscribeOtherClients, buildSessionTokenMismatchPayload, sendSessionError } from '../handler-utils.js'
import { scopeConversationsToClient, boundConversationId } from '../conversation-scope.js'
import { isBoundClient, markConversationFrame } from '../environments/authority.js'
import { ReadLimitError, ReadCancelledError, admissionFor } from '../utils/read-limiter.js'
import { sendChunkedWithBackpressure, sendHistoryEntry, incompleteReplayEndFields, oversizedReplayPlaceholder, noteSessionReplayed, replaySeqOffset } from '../ws-history.js'
import { createLogger, loggerForSession } from '../logger.js'
import { getProvider, resolveDaemonDefaultProvider, transcriptProviderOf } from '../providers.js'
import { findLiveClaudeHolder as defaultFindLiveClaudeHolder, readLiveClaudeHolders as defaultReadLiveClaudeHolders, describeHolderHost } from '../conversation-owners.js'
import { scanCodexThreads as defaultScanCodexThreads, findCodexThreadHolder as defaultFindCodexThreadHolder, readHeldCodexThreads as defaultReadHeldCodexThreads } from '../codex-threads.js'
import { deriveTakeoverName, firstPromptOf } from '../takeover-name.js'
import { NATIVE_RESUME_DRIVER } from '../codex-native-resume.js'

const log = createLogger('ws')

// Transcript reads are admitted through the one limiter that sits under every
// transcript reader (jsonl-reader.js `transcriptReadLimiter`).
const defaultTranscriptReadLimiter = transcriptReadLimiter

// An AbortSignal that fires when `ws` closes. `dispose` removes the listener.
function signalOnClose(ws) {
  const ac = new AbortController()
  if (ws?.readyState === 2 || ws?.readyState === 3) ac.abort()
  const onClose = () => ac.abort()
  if (typeof ws?.once === 'function') ws.once('close', onClose)
  return {
    signal: ac.signal,
    dispose: () => { if (typeof ws?.removeListener === 'function') ws.removeListener('close', onClose) },
  }
}

// UUID v4-ish shape guard shared by resume_conversation and the read-only
// transcript handler — rejects anything that isn't a canonical conversation id
// before it reaches the filesystem, closing path-traversal via the id segment.
const CONVERSATION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// Prefer the provider-TAGGED sources (#7828) so every discovered conversation
// carries its provider; fall back to bare dirs (untagged), then the scanner
// default (~/.claude/projects).
function scanOptsFor(ctx) {
  const tagged = ctx.runtime.transcriptSources
  if (Array.isArray(tagged) && tagged.length > 0) return { projectsDirs: tagged }
  return ctx.runtime.projectsDirs ? { projectsDirs: ctx.runtime.projectsDirs } : {}
}

async function handleListConversations(ws, client, msg, ctx) {
  // ctx.scanConversations override allows tests to inject a stub and skip real fs.
  const scan = ctx.scanConversations || defaultScanConversations
  try {
    // Pass provider-driven sources when available (#2965, #7828).
    const scanOpts = scanOptsFor(ctx)
    // Scanning reads the head of every transcript in the store, so it is admitted
    // through the same limiter as every other transcript read.
    const closing = signalOnClose(ws)
    let all
    try {
      all = await (ctx.transcriptReadLimiter || defaultTranscriptReadLimiter).submit(
        { key: `scan\0${JSON.stringify(scanOpts)}`, ...admissionFor(client, isBoundClient), signal: closing.signal },
        () => scan(scanOpts),
      )
      // #9527: outside Codex threads, listed only where they can be taken over.
      if (codexTakeoverAvailable()) {
        const codex = await (ctx.transcriptReadLimiter || defaultTranscriptReadLimiter).submit(
          { key: 'scan-codex', ...admissionFor(client, isBoundClient), signal: closing.signal },
          () => (ctx.scanCodexThreads || defaultScanCodexThreads)(),
        ).catch((err) => {
          if (err instanceof ReadCancelledError) throw err
          log.warn(`Failed to scan Codex threads: ${err.message}`)
          return []
        })
        if (codex.length > 0) all = [...all, ...codex].sort((a, b) => (b?.modifiedAtMs ?? 0) - (a?.modifiedAtMs ?? 0))
      }
    } finally {
      closing.dispose()
    }
    // Adversary A8: scope results so a bound pairing-issued client
    // cannot enumerate conversations outside its session cwd.
    const conversations = await markConversationsInUse(scopeConversationsToClient(all, client, ctx), ctx)
    ctx.transport.send(ws, { type: 'conversations_list', conversations })
  } catch (err) {
    if (err instanceof ReadCancelledError) return
    if (err instanceof ReadLimitError) {
      sendSessionError(ws, ctx, `${err.message}. Try again shortly.`)
      return
    }
    log.warn(`Failed to scan conversations: ${err.message}`)
    ctx.transport.send(ws, { type: 'conversations_list', conversations: [] })
  }
}

// -- #9527: taking over a conversation another app started ------------------

/** A registered provider class, or null for an unknown name. */
function providerClassOf(name) {
  try { return getProvider(name) } catch { return null }
}

/** A provider that can resume a Claude-store conversation: claude family + resume capability. */
function canResumeClaude(name) {
  return typeof name === 'string' && transcriptProviderOf(name) === 'claude' && providerClassOf(name)?.capabilities?.resume === true
}

/**
 * The provider a resumed conversation runs on. An explicit request must name a
 * provider that can read the conversation; otherwise the focused session's
 * provider when it can, then the daemon default when it can, then claude-sdk.
 * @returns {{ ok: true, provider: string } | { ok: false, reason: string }}
 */
function resolveResumeProvider(requested, client, ctx) {
  if (requested !== undefined && requested !== null) {
    if (canResumeClaude(requested)) return { ok: true, provider: requested }
    // #9527: a Codex thread is taken over by the app-server driver only.
    if (requested === 'codex' && codexTakeoverAvailable()) return { ok: true, provider: 'codex' }
    return { ok: false, reason: `Provider ${typeof requested === 'string' ? requested : '(invalid)'} cannot resume this conversation` }
  }
  const active = client.activeSessionId && ctx.sessions.sessionManager.getSession(client.activeSessionId)
  const activeProvider = active?.provider ?? active?.session?.provider
  if (canResumeClaude(activeProvider)) return { ok: true, provider: activeProvider }
  const daemonDefault = resolveDaemonDefaultProvider(ctx.services.config)
  if (canResumeClaude(daemonDefault)) return { ok: true, provider: daemonDefault }
  if (canResumeClaude('claude-sdk')) return { ok: true, provider: 'claude-sdk' }
  return { ok: false, reason: 'No provider that can resume Claude conversations is available' }
}

/** Is the Codex provider the app-server driver, the only one that can resume a thread? */
function codexTakeoverAvailable() {
  return providerClassOf('codex')?.nativeResumeDriver === NATIVE_RESUME_DRIVER
}

/**
 * Who holds Codex thread `threadId`: a session of this daemon, or another
 * process with its writer lock open. When the early check cannot run the
 * takeover proceeds: Codex's app-server refuses a second writer itself.
 */
async function findCodexHolder(threadId, ctx) {
  const own = ctx.sessions.sessionManager.findConversationOwner?.(threadId)
  if (own) return { state: 'held', host: 'chroxy', sessionId: own.sessionId, sessionName: own.name || null }
  const r = await (ctx.findCodexThreadHolder || defaultFindCodexThreadHolder)(threadId)
  if (r.state === 'unknown') {
    log.warn(`Codex writer-lock check unavailable (${r.reason}); relying on the app-server's own refusal`)
    return { state: 'free' }
  }
  return r
}

/**
 * Who holds `conversationId`: a session of this daemon, a live Claude Code
 * process, nobody, or unknown (which callers treat as held).
 */
function findConversationHolder(conversationId, ctx) {
  try {
    const sm = ctx.sessions.sessionManager
    if (typeof sm?.findConversationOwner !== 'function') return { state: 'unknown', reason: 'this daemon cannot list its own conversations' }
    const own = sm.findConversationOwner(conversationId)
    if (own) return { state: 'held', host: 'chroxy', sessionId: own.sessionId, sessionName: own.name || null }
    const find = ctx.findLiveClaudeHolder || defaultFindLiveClaudeHolder
    return find(conversationId)
  } catch (err) {
    return { state: 'unknown', reason: `the check failed (${err?.message || 'error'})` }
  }
}

/**
 * Mark the conversations another process has open, so a client can say so
 * before the user tries to take one over. When the registry cannot be read
 * nothing is marked: the resume itself still refuses.
 */
async function markConversationsInUse(conversations, ctx) {
  if (!Array.isArray(conversations) || conversations.length === 0) return conversations
  let holders = null
  try {
    const snap = (ctx.readLiveClaudeHolders || defaultReadLiveClaudeHolders)()
    if (snap.ok) holders = snap.holders
  } catch (err) {
    log.warn(`Failed to read the Claude session registry: ${err.message}`)
  }
  let codexHeld = null
  if (conversations.some((c) => c?.provider === 'codex')) {
    try {
      const snap = await (ctx.readHeldCodexThreads || defaultReadHeldCodexThreads)()
      if (snap.ok) codexHeld = snap.held
    } catch (err) {
      log.warn(`Failed to read Codex writer locks: ${err.message}`)
    }
  }
  const sm = ctx.sessions.sessionManager
  return conversations.map((c) => {
    if (!c || typeof c.conversationId !== 'string') return c
    const isCodex = c.provider === 'codex'
    if (c.provider != null && c.provider !== 'claude' && !isCodex) return c
    const own = sm.findConversationOwner?.(c.conversationId)
    if (own) return { ...c, inUse: true, inUseBy: 'chroxy' }
    if (isCodex) return codexHeld?.has(c.conversationId.toLowerCase()) ? { ...c, inUse: true, inUseBy: 'codex' } : c
    const live = holders?.get(c.conversationId.toLowerCase())
    if (live) return { ...c, inUse: true, inUseBy: live.host }
    return c
  })
}

async function handleSearchConversations(ws, client, msg, ctx) {
  const { query, maxResults } = msg
  const search = ctx.searchConversations || defaultSearchConversations
  const closing = signalOnClose(ws)
  try {
    // A session-scoped connection searches only the conversation its own session
    // is running: the source is chosen BEFORE anything is read, ranked or
    // truncated, so what other conversations contain cannot change the answer.
    const scoped = isBoundClient(client)
    const own = scoped ? boundConversationId(client, ctx) : null
    const ownCwd = scoped ? ctx.sessions.sessionManager?.getSession?.(client.boundSessionId)?.cwd : null
    // Source selection needs BOTH the conversation association and the project
    // that association lives in (the daemon's own derivation from the session's cwd).
    const searchOpts = scoped
      ? { maxResults, conversationId: own, projectDirName: typeof ownCwd === 'string' && ownCwd ? projectSlug(ownCwd) : null }
      : { maxResults }
    const all = scoped && (!own || !searchOpts.projectDirName)
      ? []
      : await (ctx.transcriptReadLimiter || defaultTranscriptReadLimiter).submit(
        { key: `search\0${query}\0${maxResults ?? ''}\0${own ?? ''}`, ...admissionFor(client, isBoundClient), signal: closing.signal },
        () => search(query, searchOpts),
      )
    // The cwd check still applies to what comes back.
    const results = scopeConversationsToClient(all, client, ctx)
    ctx.transport.send(ws, { type: 'search_results', query, results })
  } catch (err) {
    if (err instanceof ReadCancelledError) return
    if (err instanceof ReadLimitError) {
      sendSessionError(ws, ctx, `${err.message}. Try again shortly.`)
      return
    }
    log.warn(`Failed to search conversations: ${err.message}`)
    ctx.transport.send(ws, { type: 'search_results', query, results: [] })
  } finally {
    closing.dispose()
  }
}

async function handleResumeConversation(ws, client, msg, ctx) {
  // Bound clients cannot create new sessions via resume
  if (client.boundSessionId) {
    // See #2904 — include bound session name so the client can show an
    // actionable message instead of an opaque "Not authorized".
    // Issue #2912: shape is shared with every other SESSION_TOKEN_MISMATCH
    // emit site via buildSessionTokenMismatchPayload.
    ctx.transport.send(ws, {
      type: 'session_error',
      ...buildSessionTokenMismatchPayload({
        sessionManager: ctx.sessions.sessionManager,
        boundSessionId: client.boundSessionId,
        message: 'Not authorized: client is bound to a specific session',
      }),
    })
    return
  }

  const { conversationId: rawConversationId, cwd } = msg
  if (!rawConversationId || typeof rawConversationId !== 'string') {
    sendSessionError(ws, ctx, 'Missing conversationId')
    return
  }
  // Validate conversationId is a UUID to prevent path traversal
  if (!CONVERSATION_ID_RE.test(rawConversationId)) {
    sendSessionError(ws, ctx, 'Invalid conversationId format')
    return
  }
  // #9527: one conversation, one spelling. The id is matched against the
  // registry and this daemon's sessions by string, while a case-insensitive
  // filesystem opens the same transcript for any casing — so an uppercase id
  // must not read as a different, free conversation.
  const conversationId = rawConversationId.toLowerCase()
  // #9527: the conversation is resumed on a provider that can read it. The
  // capability is checked on THAT provider, not on whatever session the client
  // happens to have focused.
  // #9747: a conversation that ran on a configured connection goes on there, on
  // the provider that connection belongs to. Never moved to another account.
  const recorded = msg.provider === 'codex' ? null : ctx.sessions.sessionManager.archivedConversationConnection?.(conversationId) ?? null
  const target = resolveResumeProvider(msg.provider ?? recorded?.provider, client, ctx)
  if (recorded && target.ok && target.provider !== recorded.provider) {
    sendSessionError(ws, ctx, `This conversation ran on the connection "${recorded.connectionId}" of ${recorded.provider}. Resume it there, or start a new session to use ${target.provider}.`)
    return
  }
  if (!target.ok) {
    sendSessionError(ws, ctx, target.reason)
    return
  }
  if (cwd) {
    const cwdError = validateCwdAllowed(cwd, ctx.services.config)
    if (cwdError) {
      sendSessionError(ws, ctx, cwdError)
      return
    }
  }
  // #9527: never become a second writer. Refuse while this daemon or any live
  // Claude Code process (the desktop app, a terminal) still has it open, and
  // while that cannot be determined.
  const holder = target.provider === 'codex'
    ? await findCodexHolder(conversationId, ctx)
    : findConversationHolder(conversationId, ctx)
  if (holder.state !== 'free') {
    ctx.transport.send(ws, {
      type: 'session_error',
      code: 'CONVERSATION_IN_USE',
      conversationId,
      message: holder.state === 'held'
        ? `This conversation is still open in ${describeHolderHost(holder.host)}${holder.sessionName ? ` ("${holder.sessionName}")` : ''}. Close it there, then take it over.`
        : `Cannot tell whether this conversation is still open elsewhere: ${holder.reason}. Not resuming it, to avoid two writers on one transcript.`,
      ...(holder.state === 'held' ? { inUseBy: holder.host, ...(holder.sessionId ? { sessionId: holder.sessionId } : {}) } : {}),
    })
    return
  }
  // A Codex thread resumes in its own working directory. With no hint from the
  // client it is looked up in Codex's store, and validated like any other cwd.
  let resumeCwd = cwd
  let threadPreview = null
  if (target.provider === 'codex' && !resumeCwd) {
    const threads = await (ctx.scanCodexThreads || defaultScanCodexThreads)().catch(() => [])
    const thread = threads.find((t) => t.conversationId?.toLowerCase() === conversationId)
    resumeCwd = thread?.cwd
    threadPreview = thread?.preview ?? null
    if (!resumeCwd) {
      sendSessionError(ws, ctx, 'This Codex thread was not found in the Codex store')
      return
    }
    const cwdError = validateCwdAllowed(resumeCwd, ctx.services.config)
    if (cwdError) {
      sendSessionError(ws, ctx, cwdError)
      return
    }
  }
  // #9541: the earlier turns of a Claude conversation, read BEFORE the re-check
  // below so nothing is awaited between that re-check and createSession. Only
  // reached once the holder check has passed (a refusal reads nothing). A read
  // that cannot be served does not stop the takeover: the seed then says so.
  // Codex keeps today's behaviour: its thread is not in a transcript we can read.
  let earlier = null
  let takeoverAccounting = null
  let permissionMode
  const closing = signalOnClose(ws)
  try {
    if (target.provider !== 'codex') {
      earlier = await ctx.sessions.sessionManager.readEarlierTurns?.({
        conversationId,
        cwd: resumeCwd,
        sources: ctx.runtime?.transcriptSources,
        readOpts: { ...admissionFor(client, isBoundClient), signal: closing.signal },
      })
      // Like the transcript, read the saved accounting before the final
      // ownership check. Nothing can yield between that check and creation.
      if (!closing.signal.aborted) {
        takeoverAccounting = await ctx.sessions.sessionManager.readTakeoverAccounting?.(conversationId)
      }
    }
    if (!closing.signal.aborted) {
      permissionMode = await ctx.sessions.sessionManager.conversationPermissionMode?.(conversationId, target.provider)
    }
  } finally {
    closing.dispose()
  }
  // The connection went away while the read ran: nobody to answer, nothing created.
  if (closing.signal.aborted) return
  // The Codex checks above await (lsof, the store scan), so a second takeover
  // of the same thread may have started meanwhile: ask this daemon again, with
  // nothing awaited between the answer and createSession.
  const late = ctx.sessions.sessionManager.findConversationOwner(conversationId)
  if (late) {
    ctx.transport.send(ws, {
      type: 'session_error',
      code: 'CONVERSATION_IN_USE',
      conversationId,
      message: `This conversation is still open in ${describeHolderHost('chroxy')}${late.name ? ` ("${late.name}")` : ''}. Close it there, then take it over.`,
      inUseBy: 'chroxy',
      sessionId: late.sessionId,
    })
    return
  }
  try {
    // Distinct tab names: the first prompt, the thread's title, or the folder.
    const name = deriveTakeoverName({
      explicit: msg.name,
      firstPrompt: firstPromptOf(earlier?.entries),
      preview: threadPreview,
      cwd: resumeCwd,
    })
    const sessionId = ctx.sessions.sessionManager.createSession({
      ...(target.provider === 'codex' ? { takeoverThreadId: conversationId } : { resumeSessionId: conversationId }),
      cwd: resumeCwd || undefined,
      name,
      nameOrigin: typeof msg.name === 'string' && msg.name.trim() ? 'explicit' : 'prompt',
      provider: target.provider,
      ...(permissionMode != null ? { permissionMode, restorePermissionMode: true } : {}),
      ...(!allowsAutoAtAdmission(client, ctx.services.config) ? { allowAuto: false } : {}),
      ...(recorded ? { connectionId: recorded.connectionId } : {}),
      ...(takeoverAccounting ? { takeoverAccounting } : {}),
    })
    // #9541: history only, before anything can be replayed. A failure here must not
    // undo a takeover that already created the session.
    if (earlier && typeof ctx.sessions.sessionManager.seedEarlierHistory === 'function') {
      try {
        ctx.sessions.sessionManager.seedEarlierHistory(sessionId, earlier)
      } catch (err) {
        log.warn(`Failed to seed the earlier turns of ${conversationId}: ${err.message}`)
      }
    }
    // #5563: index-maintaining helpers.
    ctx.transport.setActiveSession(client, sessionId)
    ctx.transport.subscribeClient(client, sessionId)
    const entry = ctx.sessions.sessionManager.getSession(sessionId)
    ctx.transport.send(ws, { type: 'session_switched', sessionId, name: entry.name, cwd: entry.cwd, conversationId: entry.session.resumeSessionId || entry.session.takenOverThreadId || null })
    ctx.transport.sendSessionInfo(ws, sessionId)
    ctx.transport.replayHistory(ws, sessionId)
    ctx.transport.broadcastSessionList()
    autoSubscribeOtherClients(sessionId, ws, ctx)
    broadcastFocusChanged(client, sessionId, ctx)
  } catch (err) {
    sendSessionError(ws, ctx, err.message)
  }
}

/**
 * Read-only transcript endpoint (#6860, epic #6765).
 *
 * Streams a CLOSED conversation's full history back to the requesting client
 * straight off the persisted store (the Claude Code CLI JSONL layer under
 * `~/.claude/projects/`) — WITHOUT calling `createSession` or spawning any
 * provider process. Because it reads persisted bytes rather than driving a live
 * process, it works uniformly for every provider, including those whose
 * `capabilities.resume === false` (BYOK, Codex, Gemini, user-shell) for which
 * `resume_conversation` is refused outright.
 *
 * Access follows the same scoping as `list_conversations`/`search_conversations`
 * (`scopeConversationsToClient`): an UNBOUND client (primary token / dashboard)
 * may read any conversation; a session-scoped client may read only the
 * conversation its own session is running (conversation-scope.js) — anything
 * else, or any case where the daemon does not know that association, is
 * rejected. Reads go through a shared limiter (daemon-wide and per-connection
 * caps, a bounded queue, coalescing of identical in-flight reads, and
 * cancellation when the connection closes).
 *
 * The response reuses the existing `history_replay_start` / `message` /
 * `history_replay_end` server→client frames (identical to `handleRequestFullHistory`,
 * only sourced from disk) so clients render it with their existing renderers.
 * The replay frames carry the `conversationId` in the `sessionId` field — there
 * is no live session, and a resumed session always gets a fresh id distinct from
 * the conversationId, so this cannot collide with or clobber a live session's
 * transcript.
 *
 * `history_replay_start` carries `truncated` for the slice actually sent (#7501),
 * from the same meta reader `getFullHistoryAsync` uses — this path is subject to
 * jsonl-reader's `MAX_MESSAGES` / `MAX_TRANSCRIPT_BYTES` caps exactly as the
 * full-history path is, and used to omit the field entirely.
 */
async function handleRequestConversationTranscript(ws, client, msg, ctx) {
  const { conversationId } = msg
  if (!conversationId || typeof conversationId !== 'string') {
    sendSessionError(ws, ctx, 'Missing conversationId')
    return
  }
  // UUID guard — path-traversal protection (same gate as resume_conversation).
  if (!CONVERSATION_ID_RE.test(conversationId)) {
    sendSessionError(ws, ctx, 'Invalid conversationId format')
    return
  }

  // Every failure from here on names the conversation it answers, with a
  // stable code, so a viewer waiting on THIS conversation can settle on the
  // reason instead of waiting out its inactivity timer.
  const fail = (message, reason) => ctx.transport.send(ws, {
    type: 'session_error',
    message,
    code: 'TRANSCRIPT_UNAVAILABLE',
    conversationId,
    // `reason` is the stable, machine-readable cause (#7828); only set where a
    // client acts on it, so the message text is never parsed.
    ...(reason ? { reason } : {}),
  })

  // A session-scoped connection may read only the conversation its own session
  // is running. Decided from the daemon's association between the session and
  // its conversation — before any scan or file access, and without consulting
  // anything the client supplied. No known association means no access.
  const scoped = isBoundClient(client)
  if (scoped && conversationId !== boundConversationId(client, ctx)) {
    fail('Not authorized to view this conversation')
    return
  }

  // Resolve the conversation's recorded cwd authoritatively from the persisted
  // store (the scanner reads the same JSONL layer list_conversations does). Only
  // fall back to a client-provided cwd hint when the scan can't find it (e.g. a
  // tiny conversation below the scanner's MIN_FILE_SIZE floor).
  const scan = ctx.scanConversations || defaultScanConversations
  //
  // The same conversation id can exist under more than one provider's store.
  // Collect EVERY match; the optional `provider` on the request selects one. An
  // id that matches several providers with no selector is refused rather than
  // resolved by whichever the scanner happened to list first (#7828).
  let matches = []
  try {
    const all = await scan(scanOptsFor(ctx))
    matches = Array.isArray(all) ? all.filter((c) => c?.conversationId === conversationId) : []
  } catch (err) {
    // Scan failure is non-fatal — fall through to the client-provided cwd hint.
    log.warn(`Transcript scan failed for ${conversationId}: ${err.message}`)
  }
  const wantedProvider = typeof msg.provider === 'string' && msg.provider ? msg.provider : null
  // Authorization comes BEFORE any answer that depends on how many records
  // exist or which providers hold them: a bound client is shown only the
  // records it may see, and when every record is outside its scope it gets the
  // same response a single out-of-scope record always got.
  if (matches.length > 0) {
    matches = scopeConversationsToClient(matches, client, ctx)
    if (matches.length === 0) {
      fail('Not authorized to view this conversation')
      return
    }
  }
  if (wantedProvider) matches = matches.filter((c) => c?.provider === wantedProvider)
  if (matches.length > 1) {
    const providers = new Set(matches.map((c) => c?.provider))
    fail(providers.size > 1
      ? 'This conversation id exists under more than one provider and cannot be opened unambiguously from here. Open it from its provider\'s own session list.'
      : 'Conversation id has more than one record for this provider, so it cannot be read unambiguously')
    return
  }
  const conv = matches[0] || null

  let cwd = conv?.cwd || null
  if (!cwd && scoped) {
    // The directory comes from the daemon's own record of the session, never
    // from the request.
    const ownCwd = ctx.sessions.sessionManager?.getSession?.(client.boundSessionId)?.cwd
    cwd = typeof ownCwd === 'string' && ownCwd ? ownCwd : null
  } else if (!cwd && typeof msg.cwd === 'string' && msg.cwd) {
    // Client-supplied fallback: validate it against the same path hygiene the
    // create/resume paths enforce before trusting it to resolve a filesystem path.
    const cwdError = validateCwdAllowed(msg.cwd, ctx.services.config)
    if (cwdError) {
      fail(cwdError)
      return
    }
    // Defense-in-depth: validateCwdAllowed already resolved + vetted the realpath
    // but discarded it. Canonicalize ONCE here and reuse the resolved path for
    // BOTH the scope check and the on-disk read, so a symlinked hint can't point
    // the scope check at one directory and the file read at another.
    try {
      cwd = realpathSync(msg.cwd)
    } catch {
      fail(`Cannot resolve path: ${msg.cwd}`)
      return
    }
  }

  if (!cwd) {
    fail(`Conversation not found: ${conversationId}`)
    return
  }

  // Scope enforcement — reuse the guard list_conversations/search_conversations
  // use. A bound client that can't see this cwd gets an empty set → reject.
  const inScope = scopeConversationsToClient([{ conversationId, cwd }], client, ctx)
  if (inScope.length === 0) {
    fail('Not authorized to view this conversation')
    return
  }

  // Read the transcript from disk. NO createSession, NO provider spawn. Reader is
  // injectable for tests so the suite never touches the real ~/.claude/projects.
  //
  // #7501 — through the META reader, not the array-returning sibling one line
  // away. This path is subject to jsonl-reader's OWN two caps (the 500
  // most-recent `MAX_MESSAGES` window and the `MAX_TRANSCRIPT_BYTES` tail read),
  // and the array alone cannot express either: 500 entries back is equally the
  // shape of a complete 500-message conversation. This is the SAME reader
  // `getFullHistoryAsync` uses for the full-history path (#7484) rather than a
  // second meta implementation, so both replays report the same caps from one
  // place and cannot drift apart.
  //
  // #7828 — the file is chosen by the conversation's OWN provider and locator,
  // never by assuming Claude's layout. A refusal (unknown/unsupported provider,
  // mismatched or escaping locator) is a session_error; nothing is retried
  // against another provider's store.
  const source = resolveTranscriptSource({
    // A conversation the scan found carries its provider (absent => unknown).
    // The cwd-hint path has no scan record and is Claude-only unless the
    // request names another provider, which then reports its own refusal.
    provider: conv ? conv.provider : (wantedProvider || 'claude'),
    conversationId,
    cwd,
    sourceLocator: conv?.sourceLocator ?? null,
    sources: ctx.runtime.transcriptSources,
  })
  if (!source.ok) {
    fail(source.reason, source.code === 'unsupported' ? 'unsupported' : undefined)
    return
  }
  const readTranscript = ctx.readConversationTranscript || defaultReadConversationTranscript
  let messages = []
  let truncated = false
  const limiter = ctx.transcriptReadLimiter || defaultTranscriptReadLimiter
  const closing = signalOnClose(ws)
  try {
    // Duplicate in-flight requests for the same file share one read.
    const readKey = `${source.path}\0${source.identity ? `${source.identity.dev}:${source.identity.ino}` : ''}`
    const read = await limiter.submit(
      { key: readKey, ...admissionFor(client, isBoundClient), signal: closing.signal },
      (signal) => readTranscript(source.path, undefined, { expectedIdentity: source.identity, signal, admitted: true }),
    )
    if (Array.isArray(read)) {
      // The pre-#7501 reader shape. `ctx.readConversationTranscript` is a
      // TEST-ONLY injection seam — nothing in production injects it, so this
      // branch is unreachable outside the suite — and a legacy fixture still
      // supplies a bare array, accepted and reported as untruncated rather than
      // throwing on a shape that used to work. `false` over omitting the field:
      // omitting it puts the frame back into the exact absent-vs-false ambiguity
      // #7501 removes, and gives the wire two shapes to pin instead of one. Same
      // posture handleRequestFullHistory takes toward a descriptor-less legacy
      // manager.
      messages = read
    } else if (read && Array.isArray(read.messages)) {
      messages = read.messages
      // Strict boolean, matching how both clients read this family of field.
      truncated = read.truncated === true
    }
  } catch (err) {
    // The connection went away while the read waited or ran: nobody to answer.
    if (err instanceof ReadCancelledError || err?.code === 'cancelled') return
    if (err instanceof ReadLimitError) {
      fail(`${err.message}. Try again shortly.`)
      return
    }
    // #7828 — a missing/unreadable file or a corrupt record is a DATA error, not
    // an empty successful transcript: say so, and send no replay frames.
    log.warn(`Failed to read transcript for ${conversationId}: ${err.message}`)
    fail(err?.name === 'TranscriptDataError' ? err.message : 'Transcript could not be read. Try again.')
    return
  } finally {
    closing.dispose()
  }

  // Stream back using the SAME wire shape as request_full_history so existing
  // renderers light up. `sessionId` carries the conversationId (read-only; no
  // live session exists for a closed conversation).
  //
  // Route through ctx.transport so a method-style sender keeps its receiver;
  // the shared loop only ever needs a (ws, payload) callable.
  // Frames of this replay name the conversation in `sessionId`; the conversation
  // was authorised above, so they are marked as conversation frames (see
  // markConversationFrame) and the delivery rule for other-session tags skips them.
  const send = (target, payload) => ctx.transport.send(target, markConversationFrame(payload))

  // #7501 — `truncated` describes the collection ACTUALLY SENT, and is emitted
  // unconditionally: absence reads to a client exactly like `truncated: false`,
  // which is what let this path hand the viewer the last 500 messages of a
  // 5,000-message conversation with nothing on the wire saying so.
  send(ws, { type: 'history_replay_start', sessionId: conversationId, truncated, fullHistory: true, conversationId })

  // #7480 — the THIRD path through the #4833 chunk-and-drain loop, and the
  // second one that had no `bufferedAmount` check at all: it pushed the whole
  // transcript onto the socket in one turn of the event loop.
  // `MAX_TRANSCRIPT_BYTES` caps the transcript, not how much of it is buffered
  // on the socket at once, so a large transcript on a slow link could still
  // sail past the 1MB EVICT_THRESHOLD in ws-client-sender.js — which CLOSES
  // the client. Measured on the pre-fix code, a 30-entry fat transcript peaked
  // at 6,148,308 bytes buffered: 5.9x the eviction line.
  sendChunkedWithBackpressure(ws, messages, {
    // #9924 R2: keyed by the id its frames carry in `sessionId`, so two transcript
    // replays of one conversation end in the order they started.
    laneKey: conversationId,
    // #9924: an entry too large to ever write safely is replayed in reduced form.
    onOversize: (entry, bytes) => oversizedReplayPlaceholder(entry, bytes, conversationId),
    emit: (entry) => {
      send(ws, {
        type: 'message',
        messageType: entry.type,
        content: entry.content,
        tool: entry.tool,
        timestamp: entry.timestamp,
        sessionId: conversationId,
      })
    },
    // #9021: a throwing entry stops the replay and ends it with an incomplete end.
    onError: (err, entry) => finishTranscript(incompleteReplayEndFields(conversationId, err, entry)),
    onDone: () => finishTranscript(),
  })
  function finishTranscript(endFields = {}) {
      send(ws, { type: 'history_replay_end', sessionId: conversationId, ...endFields })
      // #7340: defence-in-depth. The dashboard normally DIVERTS this frame — it
      // routes `history_replay_start`/`message`/`history_replay_end` for a pending
      // transcript id into the transcript viewer, which never touches
      // `sessionStates`, so no wipe happens — and the mobile app has no transcript
      // surface at all. This covers the fail-safe branch where the diversion is not
      // armed (a raw client, or a frame that arrives without a pending request), in
      // which case the client wipes its ACTIVE session's badge list because
      // `conversationId` is a closed transcript with no live session behind it.
      // Idempotent either way: both clients dedupe `agent_spawned` by `toolUseId`.
      //
      // The re-seed is CONDITIONAL, so it stays inside onDone rather than being
      // hoisted out of the now-asynchronous loop: hoisting it would fire it
      // before the replay frames it repairs, which is exactly the ordering the
      // #7340 fix exists to establish.
      if (client?.activeSessionId) {
        ctx.transport.reseedActiveAgents(ws, client.activeSessionId)
      }
  }
}

async function handleRequestFullHistory(ws, client, msg, ctx) {
  const targetId = (typeof msg.sessionId === 'string' && msg.sessionId) || client.activeSessionId
  if (!targetId || !resolveSession(ctx, msg, client)) {
    const message = msg.sessionId
      ? `Session not found: ${msg.sessionId}`
      : 'No active session'
    sendSessionError(ws, ctx, message)
    return
  }
  const sessionManager = ctx.sessions.sessionManager
  // Same admission as the strict transcript endpoint: the read is capped
  // daemon-wide and per connection, and stops when the connection closes.
  const closing = signalOnClose(ws)
  let history
  try {
    history = await sessionManager.getFullHistoryAsync(targetId, { ...admissionFor(client, isBoundClient), signal: closing.signal })
  } catch (err) {
    if (err instanceof ReadLimitError) {
      sendSessionError(ws, ctx, `${err.message}. Try again shortly.`)
      return
    }
    throw err
  } finally {
    closing.dispose()
  }
  if (closing.signal.aborted) return
  // #7484 — `getFullHistoryAsync` returns a descriptor: WHICH source it read
  // (the on-disk JSONL transcript or the ring buffer) alongside the entries and
  // that source's own truncation. Both decisions below turn on it, and neither
  // can be recovered from the entries: a JSONL slice and a ring slice are the
  // same shape of array.
  //
  // A bare array is the pre-#7484 shape. Accepted, and read as the ring buffer
  // it always was, so a legacy ctx fixture keeps replaying rather than throwing
  // — the same posture as the `typeof === 'function'` probes below. The REAL
  // manager's shape is pinned at the producer
  // (tests/session-manager-full-history-source.test.js), because every test on
  // this side stubs the manager and so cannot witness it.
  const hasDescriptor = !!history && !Array.isArray(history) && Array.isArray(history.entries)
  const fullHistory = hasDescriptor ? history.entries : (Array.isArray(history) ? history : [])
  const source = hasDescriptor && history.source === 'jsonl' ? 'jsonl' : 'ring'
  // Route through ctx.transport so a method-style sender keeps its receiver;
  // the shared loop only ever needs a (ws, payload) callable.
  const send = (target, payload) => ctx.transport.send(target, payload)

  // #7460 — frame parity with replayHistory. `truncated` is how a client learns
  // history was dropped on this replay.
  //
  // #7484 — and it must describe the collection ACTUALLY SENT. `isHistoryTruncated`
  // reports the RING BUFFER's overflow, while this handler usually sends the JSONL
  // transcript, which has its own entirely separate caps (500 most-recent
  // messages / a 25MB tail read, jsonl-reader.js). So `truncated: false` could
  // accompany a slice that silently dropped everything before the last 500.
  // Sourced from the descriptor it follows the slice; the probe survives only for
  // the legacy array shape, where the ring IS the slice.
  const truncated = hasDescriptor && typeof history.truncated === 'boolean'
    ? history.truncated
    : (typeof sessionManager.isHistoryTruncated === 'function'
      ? sessionManager.isHistoryTruncated(targetId)
      : false)
  // `latestSeq` must describe what THIS replay actually DELIVERS, not what the
  // ring buffer happens to hold. `getFullHistoryAsync` PREFERS the JSONL
  // transcript whenever `resumeSessionId` is set, and jsonl-reader.js emits only
  // user_input/response/tool_use — none of which carry `_seq`. Sourcing the
  // counter from the buffer there advertises a cursor the client never received:
  // `reconcileReplayEnd` hands it to `recordHistorySeq`, so the NEXT reconnect
  // resolves as already-current and replays NOTHING, stranding the client on the
  // lossy JSONL rebuild. Derived from the entries themselves this is unchanged on
  // the ring-buffer path — that slice is the whole buffer, so its max `_seq` IS
  // `getLatestHistorySeq()` — and correctly advertises nothing on the JSONL path.
  let latestSeq
  for (const entry of fullHistory) {
    if (entry && typeof entry._seq === 'number' && (latestSeq === undefined || entry._seq > latestSeq)) {
      latestSeq = entry._seq
    }
  }
  // #9924 R7: a session tailed on this socket keeps all its seqs in the tail band
  // (ws-history.js TAIL_HISTORY_SEQ_BASE), this replay's included.
  const seqOffset = replaySeqOffset(client, targetId)
  // Omitted, never zeroed: absence means "this replay carried no cursor", while
  // `latestSeq: 0` is a real seq the client would happily record.
  const seqFrame = latestSeq === undefined ? {} : { latestSeq: latestSeq + seqOffset }

  // #9924 R4: a full rebuild of a live session, so a later `subscribe_sessions` on
  // this connection must not send a bounded tail that would replace it.
  noteSessionReplayed(client, targetId, { full: true })
  send(ws, { type: 'history_replay_start', sessionId: targetId, truncated, fullHistory: true, ...seqFrame })

  // #7460 — the SAME chunk + bufferedAmount loop replayHistory uses, from the
  // one implementation of it. Sending a 1000-entry ring buffer synchronously
  // could push the socket past the 1MB EVICT_THRESHOLD in ws-client-sender.js
  // and CLOSE the client: "Sync Full History" — the button a user presses
  // BECAUSE the view looks wrong — was the action that could drop the
  // connection.
  // #8965: no synthesized agent_idle for a replayed result while the session runs.
  const replayBusy = () => typeof sessionManager.isSessionBusy === 'function'
    ? sessionManager.isSessionBusy(targetId)
    : false
  sendChunkedWithBackpressure(ws, fullHistory, {
    // #9924 R2: this replay's session, so it keeps its place among the other
    // replays of the same session on this socket (a later switch replay of it
    // waits for this one to end, as their start frames say).
    laneKey: targetId,
    // #9924: an entry too large to ever write safely is replayed in reduced form.
    onOversize: (entry, bytes) => oversizedReplayPlaceholder(entry, bytes, targetId),
    emit: (entry) => {
      if (entry.type === 'user_input' || entry.type === 'response' || entry.type === 'tool_use') {
        send(ws, {
          type: 'message',
          messageType: entry.type,
          content: entry.content,
          tool: entry.tool,
          timestamp: entry.timestamp,
          sessionId: targetId,
        })
      } else {
        // This is the SECOND replay path, and both per-entry duties — the
        // `_seq` → `historySeq` map (#7454) and the `result` → `agent_idle`
        // synthesis (#7459 / #4628) — come from ws-history.js's shared emitter
        // rather than a copy that can drift away from it again.
        sendHistoryEntry(send, ws, targetId, entry, client, replayBusy, seqOffset)
      }
    },
    // #9021: a throwing entry stops the replay and ends it with an incomplete end
    // (no latestSeq); the same closing steps follow, minus the JSONL idle heal.
    onError: (err, entry) => finishFullHistory(incompleteReplayEndFields(targetId, err, entry, seqOffset)),
    onDone: () => finishFullHistory(),
  })
  function finishFullHistory(endFields = null) {
      // #7484 — the JSONL path's heal. `sendHistoryEntry` synthesizes
      // `agent_idle` from a replayed `result`, and a JSONL slice has none:
      // jsonl-reader.js emits user_input/response/tool_use only. Since
      // `getFullHistoryAsync` PREFERS that transcript for any session with a
      // `resumeSessionId` — the normal state of a live claude-family session —
      // the #4628 heal could not fire on the source almost every "Sync Full
      // History" press actually reads.
      //
      // The stale chip is CLIENT-side state: a live `tool_start` whose
      // `tool_result` never arrived (a dropped PostToolUse hook).
      // `history_replay_start` deliberately PRESERVES that set (#4466) and
      // nothing in a JSONL slice can clear it — those entries rebuild as
      // `message` frames, which touch no tool state. `agent_idle` is the only
      // frame that clears it and is not replay-gated.
      //
      // ONE heal, at the end, rather than a per-entry synthesis: JSONL rows
      // carry no dependable turn boundary to hang one on, and landing after the
      // last entry is what makes it unable to wipe an activeTools set
      // MID-replay. Before `history_replay_end`, so it stays inside the window
      // where the #4466 reasoning holds.
      //
      // NOT while `isSessionBusy` reports the session LIVE. `agent_idle` sets
      // isIdle, clears streamingMessageId (hiding the stop button) and clears
      // activeTools — all true after a finished turn, and no `agent_busy` is
      // coming to undo it before the next turn starts.
      //
      // #7507 — "live" here is deliberately WIDER than mid-turn, and the comment
      // this replaced described only the narrow half. `isSessionBusy` is
      // `entry.session.isRunning`, which BaseSession defines as
      // `_isBusy || _backgroundShellTracker.size > 0`: a session whose turn has
      // ENDED but which still holds an un-polled `Bash(run_in_background: true)`
      // shell reads busy (#4307; the 60s advisory sweep must not flip liveness,
      // #5247, so release comes only from BashOutput / destroy / the 4h hard
      // quiesce). Do NOT "simplify" this to `_isBusy`.
      //
      // The reason is CONSISTENCY WITH THE SERVER'S SINGLE BUSY AUTHORITY, not
      // mid-turn correctness. `listSessions()` publishes that same `isRunning` as
      // each entry's `isBusy`, and BOTH clients re-derive `isIdle` from it on
      // every `session_list` and `session_activity` (#4639 for the dashboard;
      // #7518 gave the mobile app the same two paths, via the shared store-core
      // `isIdlePatches` derivation and the shared `session_activity` dispatch
      // entry). A narrower `_isBusy` guard would emit an `agent_idle` that the
      // very next broadcast reverts — a flicker, not a heal, on either client.
      // Pinned by behaviour in
      // tests/conversation-full-history-replay.test.js (a real SessionManager +
      // BaseSession) and at the producer in
      // tests/session-manager-full-history-source.test.js.
      //
      // Until #7518 that argument held for the dashboard ALONE: the app had
      // neither path, so the suppression was a pure false negative there — this
      // synthesized `agent_idle` was the only thing that could clear a stale
      // chip (#7479 N2), and a session holding an un-polled background shell
      // kept one. That is why the fix went to the CLIENT rather than forking
      // this guard per client, and why the guard did not change: with both
      // clients consuming the same authority, one rule is now right on both.
      //
      // One consequence still worth recording:
      //   - The LIVE path is LESS conservative than this. event-normalizer.js
      //     appends `agent_idle` to every `result` unconditionally, without
      //     consulting `isRunning`; the replay heal mirrors that fan-out
      //     (ws-history.js) everywhere except this state.
      //
      // A manager that cannot answer is treated as idle: "cannot tell" must not
      // silently become "never heal", which is the defect this fixes.
      const busy = typeof sessionManager.isSessionBusy === 'function'
        ? sessionManager.isSessionBusy(targetId)
        : false
      if (source === 'jsonl' && !busy && !endFields) {
        send(ws, { type: 'agent_idle', sessionId: targetId })
      }
      send(ws, { type: 'history_replay_end', sessionId: targetId, ...(endFields ?? seqFrame) })
      // #7340: same wipe, same repair — `request_full_history` targets a LIVE
      // session, so its confirmed-backgrounded subagents must be re-asserted
      // after the replay that cleared them.
      ctx.transport.reseedActiveAgents(ws, targetId)
      // #7457: same sweep, same repair. This end frame runs the client's
      // unanswered-prompt sweep exactly as `replayHistory`'s does, so "Sync
      // Full History" — the button a user presses BECAUSE the view looks
      // wrong — would otherwise resolve the very question they are blocked on.
      // The sibling `request_conversation_transcript` replay is exempt: its
      // frames carry a conversationId in `sessionId`, which is never a live
      // session id, so both clients' `updateSession` no-ops and the sweep
      // touches nothing.
      // #8357: PERMISSIONS FIRST, as `replayHistory`'s `finishReplay` does -- a
      // question card is gated by its own permission, which the client must
      // already hold when the question lands.
      // #8340 / #8328: the permission card. `permission_request` is
      // transient, so this full rebuild swaps the live Allow/Deny card away and
      // the replay cannot restore it; `replayHistory` re-sends after its own end
      // frame, and this path ends its own, so it must too. Same single
      // implementation (ws-history's resendPendingPermissionsForSession), which
      // keeps the #8342 session-bound-client guard.
      // #9734: the outgoing-queue snapshot is its own last link, after the end
      // frame, so a failed re-send cannot drop it. `targetId` is a LIVE session
      // here (unlike the conversation transcript above, which has no queue).
      try {
        try {
          ctx.transport.resendPendingPermissions(ws, targetId)
        } finally {
          ctx.transport.resendPendingQuestions(ws, targetId)
        }
      } finally {
        ctx.transport.sendOutgoingQueueSnapshot(ws, targetId)
      }
  }
}

async function handleRequestSessionContext(ws, client, msg, ctx) {
  const targetId = (typeof msg.sessionId === 'string' && msg.sessionId) || client.activeSessionId
  if (!targetId) {
    sendSessionError(ws, ctx, 'No active session')
    return
  }

  // Enforce session binding
  if (client.boundSessionId && client.boundSessionId !== targetId) {
    ctx.transport.send(ws, {
      type: 'session_error',
      ...buildSessionTokenMismatchPayload({
        sessionManager: ctx.sessions.sessionManager,
        boundSessionId: client.boundSessionId,
      }),
    })
    return
  }

  try {
    const sessionCtx = await ctx.sessions.sessionManager.getSessionContext(targetId)
    if (sessionCtx) {
      ctx.transport.send(ws, { type: 'session_context', ...sessionCtx })
    } else {
      sendSessionError(ws, ctx, `Session not found: ${targetId}`)
    }
  } catch (err) {
    // #4828: session-scoped — `targetId` is the active session ID in
    // scope. Legacy single-session callers may surface an empty value,
    // so fall back to module-level `log` rather than throwing inside
    // loggerForSession (same pattern as the settings-handlers sites).
    ;(targetId ? loggerForSession('ws', targetId) : log).warn(`Failed to read session context: ${err.message}`)
    sendSessionError(ws, ctx, `Failed to read session context: ${err.message}`)
  }
}

function handleRequestCostSummary(ws, client, msg, ctx) {
  const costSessions = ctx.sessions.sessionManager.listSessions()
  const sessionCosts = costSessions.map(s => ({
    sessionId: s.sessionId,
    name: s.name,
    cost: ctx.sessions.sessionManager.getSessionCost(s.sessionId),
    model: s.model || null,
  }))
  ctx.transport.send(ws, {
    type: 'cost_summary',
    totalCost: ctx.sessions.sessionManager.getTotalCost(),
    budget: ctx.sessions.sessionManager.getCostBudget(),
    sessions: sessionCosts,
    costByModel: ctx.sessions.sessionManager.getCostByModel(),
    spendRate: ctx.sessions.sessionManager.getSpendRate(),
  })
}

export const conversationHandlers = {
  list_conversations: handleListConversations,
  search_conversations: handleSearchConversations,
  resume_conversation: handleResumeConversation,
  request_conversation_transcript: handleRequestConversationTranscript,
  request_full_history: handleRequestFullHistory,
  request_session_context: handleRequestSessionContext,
  request_cost_summary: handleRequestCostSummary,
}
