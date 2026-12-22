import { describe, it, after } from 'node:test'
import { EventEmitter } from 'node:events'
import assert from 'node:assert/strict'
import { conversationHandlers } from '../../src/handlers/conversation-handlers.js'
import { createSpy, createMockSession, makeSessionIndexCtx, nsCtx } from '../test-helpers.js'
import { CliSession, buildClaudeCliArgs } from '../../src/cli-session.js'
import { SdkSession } from '../../src/sdk-session.js'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import { join } from 'node:path'
import { encodeProjectPath } from '../../src/jsonl-reader.js'
import { createReadLimiter } from '../../src/utils/read-limiter.js'
import { CodexSession } from '../../src/codex-session.js'

function makeCtx(sessions = new Map(), overrides = {}) {
  const sent = []
  return nsCtx({
    send: createSpy((ws, msg) => { sent.push(msg) }),
    broadcast: createSpy(),
    broadcastToSession: createSpy(),
    broadcastSessionList: createSpy(),
    // #5563: index-maintaining helpers backed by a real WsClientManager.
    // autoSubscribeOtherClients (handler-utils.js) iterates ctx.transport.clients; the
    // manager's empty Map is sufficient where no other clients exist.
    ...makeSessionIndexCtx(),
    sendSessionInfo: createSpy(),
    replayHistory: createSpy(),
    // #7340: both replay handlers re-assert the session's live subagents after
    // the replay frame made the client wipe them. The spy records into the SAME
    // ordered log as `send`, because ORDER is the whole contract: the client
    // wipes on `history_replay_start`, so a re-seed emitted before that frame
    // is erased by it. A spy that only counted calls passed with the re-seed
    // hoisted above the replay entirely.
    reseedActiveAgents: createSpy((_ws, sid) => { sent.push({ type: '__reseed', sessionId: sid }) }),
    // #7457: the second post-replay repair — re-assert the questions the session
    // is still blocked on, after the end frame ran the client's sweep.
    resendPendingQuestions: createSpy((_ws, sid) => { sent.push({ type: '__resend_questions', sessionId: sid }) }),
    // #8340: the third post-replay repair — the live permission card, which a
    // full rebuild swaps away and the replay (transient frame) cannot restore.
    resendPendingPermissions: createSpy((_ws, sid) => { sent.push({ type: '__resend_permissions', sessionId: sid }) }),
    // #9734: the last link of a full-history replay: the outgoing-queue snapshot,
    // sent after the end frame. Records into the same ordered log as `send`.
    sendOutgoingQueueSnapshot: createSpy((_ws, sid) => { sent.push({ type: '__queue_snapshot', sessionId: sid }) }),
    // Default test stubs — never touch real ~/.claude/projects
    scanConversations: createSpy(async () => []),
    searchConversations: createSpy(async () => []),
    // #9527: never read the real Claude session registry
    findLiveClaudeHolder: createSpy(() => ({ state: 'free' })),
    readLiveClaudeHolders: createSpy(() => ({ ok: true, holders: new Map() })),
    // #9527: never read the real ~/.codex or run lsof
    scanCodexThreads: createSpy(async () => []),
    findCodexThreadHolder: createSpy(async () => ({ state: 'free' })),
    readHeldCodexThreads: createSpy(async () => ({ ok: true, held: new Set() })),
    sessionManager: {
      getSession: createSpy((id) => sessions.get(id)),
      // The conversation the daemon associates with a session (what a
      // session-scoped client is allowed to read).
      getConversationId: createSpy((id) => sessions.get(id)?.session?.resumeSessionId ?? null),
      // #9527: no session of this daemon holds the conversation
      findConversationOwner: createSpy(() => null),
      createSession: createSpy(() => 'new-id'),
      listSessions: createSpy(() => []),
      getFullHistoryAsync: createSpy(async () => ({ entries: [], source: 'ring', truncated: false })),
      getSessionContext: createSpy(async () => null),
      getSessionCost: createSpy(() => 0),
      getTotalCost: createSpy(() => 0),
      getCostBudget: createSpy(() => null),
      getCostByModel: createSpy(() => ({})),
      getSpendRate: createSpy(() => 0),
    },
    _sent: sent,
    ...overrides,
  })
}

function makeClient(overrides = {}) {
  return {
    id: 'client-1',
    isPrimaryToken: true,
    activeSessionId: null,
    subscribedSessionIds: new Set(),
    ...overrides,
  }
}

// An OPEN, uncongested socket. `readyState` is load-bearing since #7460: the
// full-history replay runs through ws-history.js's shared chunk loop, which
// refuses to write to a non-OPEN peer exactly as replayHistory always has.
function makeWs() { return { readyState: 1, bufferedAmount: 0 } }

describe('conversation-handlers', () => {
  describe('list_conversations', () => {
    it('sends conversations_list with the array returned by the injected scanner', async () => {
      const fakeConvs = [
        { id: 'conv-1', cwd: '/tmp/repo', timestamp: 1 },
        { id: 'conv-2', cwd: '/tmp/repo', timestamp: 2 },
      ]
      const ctx = makeCtx()
      ctx.scanConversations = createSpy(async () => fakeConvs)

      await conversationHandlers.list_conversations(makeWs(), makeClient(), {}, ctx)

      assert.equal(ctx._sent.length, 1)
      assert.equal(ctx._sent[0].type, 'conversations_list')
      assert.deepEqual(ctx._sent[0].conversations, fakeConvs)
      assert.equal(ctx.scanConversations.callCount, 1)
    })

    it('sends an empty conversations_list when the scanner throws', async () => {
      const ctx = makeCtx()
      ctx.scanConversations = createSpy(async () => { throw new Error('disk read error') })

      await conversationHandlers.list_conversations(makeWs(), makeClient(), {}, ctx)

      assert.equal(ctx._sent.length, 1)
      assert.equal(ctx._sent[0].type, 'conversations_list')
      assert.deepEqual(ctx._sent[0].conversations, [])
    })

    it('a session-scoped client sees only its own session\'s conversation, not siblings in the same directory', async () => {
      const fakeConvs = [
        { conversationId: 'own', cwd: '/home/dev/Projects/chroxy' },
        { conversationId: 'sibling-same-dir', cwd: '/home/dev/Projects/chroxy' },
        { conversationId: 'sibling-nested', cwd: '/home/dev/Projects/chroxy/packages/server' },
        { conversationId: 'other-repo', cwd: '/home/dev/Projects/secret' },
        { conversationId: 'ssh', cwd: '/home/dev/.ssh' },
      ]
      const sessions = new Map()
      const bound = createMockSession()
      bound.resumeSessionId = 'own'
      sessions.set('bound-1', { session: bound, name: 'S', cwd: '/home/dev/Projects/chroxy' })
      const ctx = makeCtx(sessions)
      ctx.scanConversations = createSpy(async () => fakeConvs)
      const client = makeClient({ boundSessionId: 'bound-1' })

      await conversationHandlers.list_conversations(makeWs(), client, {}, ctx)

      const ids = ctx._sent[0].conversations.map((c) => c.conversationId).sort()
      assert.deepEqual(ids, ['own'],
        'ownership is the session\'s own conversation, not directory containment')
    })

    it('a session-scoped client whose session has no known conversation sees nothing', async () => {
      const sessions = new Map()
      sessions.set('bound-1', { session: createMockSession(), name: 'S', cwd: '/home/dev/Projects/chroxy' })
      const ctx = makeCtx(sessions)
      ctx.scanConversations = createSpy(async () => [{ conversationId: 'x', cwd: '/home/dev/Projects/chroxy' }])
      const client = makeClient({ boundSessionId: 'bound-1' })

      await conversationHandlers.list_conversations(makeWs(), client, {}, ctx)

      assert.deepEqual(ctx._sent[0].conversations, [])
    })

    it('Adversary A8: returns empty list for bound client with missing session', async () => {
      const fakeConvs = [{ conversationId: 'x', cwd: '/anywhere' }]
      const ctx = makeCtx() // empty session map
      ctx.scanConversations = createSpy(async () => fakeConvs)
      const client = makeClient({ boundSessionId: 'ghost' })

      await conversationHandlers.list_conversations(makeWs(), client, {}, ctx)

      assert.deepEqual(ctx._sent[0].conversations, [],
        'bound client with no resolvable session should see nothing (fail-closed)')
    })

    it('passes projectsDirs from ctx to the scanner (#2965)', async () => {
      const projectsDirs = ['/tmp/claude/projects', '/tmp/codex/projects']
      const ctx = makeCtx()
      ctx.runtime.projectsDirs = projectsDirs
      let capturedOpts
      ctx.scanConversations = createSpy(async (opts) => { capturedOpts = opts; return [] })

      await conversationHandlers.list_conversations(makeWs(), makeClient(), {}, ctx)

      assert.ok(capturedOpts, 'scan must be called with opts')
      assert.deepEqual(capturedOpts.projectsDirs, projectsDirs)
    })

    it('calls scanner with empty opts when ctx has no projectsDirs', async () => {
      const ctx = makeCtx()
      let capturedOpts
      ctx.scanConversations = createSpy(async (opts) => { capturedOpts = opts; return [] })

      await conversationHandlers.list_conversations(makeWs(), makeClient(), {}, ctx)

      assert.ok(capturedOpts !== undefined, 'opts must be defined')
      assert.ok(!capturedOpts.projectsDirs, 'projectsDirs must not be set when ctx lacks it')
    })
  })

  describe('search_conversations', () => {
    it('sends search_results with the array returned by the injected searcher', async () => {
      const fakeResults = [{ id: 'conv-1', snippet: 'hello world', score: 0.9 }]
      const ctx = makeCtx()
      ctx.searchConversations = createSpy(async () => fakeResults)

      await conversationHandlers.search_conversations(makeWs(), makeClient(), { query: 'hello', maxResults: 5 }, ctx)

      assert.equal(ctx._sent.length, 1)
      assert.equal(ctx._sent[0].type, 'search_results')
      assert.equal(ctx._sent[0].query, 'hello')
      assert.deepEqual(ctx._sent[0].results, fakeResults)
      assert.equal(ctx.searchConversations.callCount, 1)
      assert.equal(ctx.searchConversations.lastCall[0], 'hello')
    })

    it('sends empty search_results when the searcher throws', async () => {
      const ctx = makeCtx()
      ctx.searchConversations = createSpy(async () => { throw new Error('index missing') })

      await conversationHandlers.search_conversations(makeWs(), makeClient(), { query: 'hello' }, ctx)

      assert.equal(ctx._sent[0].type, 'search_results')
      assert.deepEqual(ctx._sent[0].results, [])
    })

    it('a session-scoped client\'s search returns only its own session\'s conversation', async () => {
      const fakeResults = [
        { conversationId: 'own', cwd: '/home/dev/Projects/chroxy', snippet: 'ok' },
        { conversationId: 'sibling', cwd: '/home/dev/Projects/chroxy', snippet: 'same directory' },
        { conversationId: 'b', cwd: '/home/dev/Projects/secret', snippet: 'password' },
      ]
      const sessions = new Map()
      const bound = createMockSession()
      bound.resumeSessionId = 'own'
      sessions.set('bound-1', { session: bound, name: 'S', cwd: '/home/dev/Projects/chroxy' })
      const ctx = makeCtx(sessions)
      ctx.searchConversations = createSpy(async () => fakeResults)
      const client = makeClient({ boundSessionId: 'bound-1' })

      await conversationHandlers.search_conversations(makeWs(), client, { query: 'password' }, ctx)

      const ids = ctx._sent[0].results.map((r) => r.conversationId)
      assert.deepEqual(ids, ['own'])
    })
  })

  describe('search_conversations source selection', () => {
    function boundSearchCtx(own) {
      const sessions = new Map()
      const bound = createMockSession()
      if (own) bound.resumeSessionId = own
      sessions.set('bound-1', { session: bound, name: 'S', cwd: '/home/dev/Projects/chroxy' })
      return makeCtx(sessions)
    }
    const guest = () => makeClient({ boundSessionId: 'bound-1' })

    it("a session-scoped client's search is restricted to its own conversation BEFORE reading or ranking", async () => {
      const ctx = boundSearchCtx('own-conv')
      ctx.searchConversations = createSpy(async (_q, opts) => {
        // What the real search does with a restriction: only that file is read.
        return opts.conversationId === 'own-conv'
          ? [{ conversationId: 'own-conv', cwd: '/home/dev/Projects/chroxy', snippet: 'x' }]
          : [{ conversationId: 'sibling', cwd: '/home/dev/Projects/chroxy', snippet: 'higher ranked' }]
      })
      await conversationHandlers.search_conversations(makeWs(), guest(), { query: 'x', maxResults: 1 }, ctx)
      assert.equal(ctx.searchConversations.calls[0][1].conversationId, 'own-conv')
      assert.deepEqual(ctx._sent[0].results.map((r) => r.conversationId), ['own-conv'])
    })

    it('with no known conversation nothing is searched at all', async () => {
      const ctx = boundSearchCtx(null)
      ctx.searchConversations = createSpy(async () => [{ conversationId: 'sibling', cwd: '/home/dev/Projects/chroxy' }])
      await conversationHandlers.search_conversations(makeWs(), guest(), { query: 'x' }, ctx)
      assert.equal(ctx.searchConversations.callCount, 0)
      assert.deepEqual(ctx._sent[0].results, [])
    })

    it("an unscoped client's search is not restricted", async () => {
      const ctx = makeCtx()
      ctx.searchConversations = createSpy(async () => [])
      await conversationHandlers.search_conversations(makeWs(), makeClient(), { query: 'x' }, ctx)
      assert.equal('conversationId' in ctx.searchConversations.calls[0][1], false)
    })
  })

  describe('resume_conversation', () => {
    it('sends session_error for invalid conversationId format', async () => {
      const ctx = makeCtx()
      await conversationHandlers.resume_conversation(makeWs(), makeClient(), { conversationId: 'not-a-uuid' }, ctx)
      assert.equal(ctx._sent[0].type, 'session_error')
      assert.match(ctx._sent[0].message, /Invalid conversationId/)
    })

    it('sends session_error when conversationId is missing', async () => {
      const ctx = makeCtx()
      await conversationHandlers.resume_conversation(makeWs(), makeClient(), {}, ctx)
      assert.equal(ctx._sent[0].type, 'session_error')
      assert.match(ctx._sent[0].message, /Missing conversationId/)
    })

    it('creates a session for a valid UUID conversationId', async () => {
      const sessions = new Map()
      const session = createMockSession()
      session.resumeSessionId = '00000000-0000-0000-0000-000000000001'
      sessions.set('new-id', { session, name: 'Resumed', cwd: '/home/user' })
      const ctx = makeCtx(sessions)
      ctx.sessions.sessionManager.createSession = createSpy(() => 'new-id')
      const client = makeClient()

      await conversationHandlers.resume_conversation(makeWs(), client, {
        conversationId: '00000000-0000-0000-0000-000000000001',
      }, ctx)

      assert.equal(ctx.sessions.sessionManager.createSession.callCount, 1)
      const switched = ctx._sent.find(m => m.type === 'session_switched')
      assert.ok(switched, 'session_switched not sent')
    })

    it('passes a saved mode from the matching sidebar conversation through to creation', async () => {
      const conversationId = '00000000-0000-0000-0000-000000000001'
      const sessions = new Map([['new-id', { session: createMockSession(), name: 'Resumed', cwd: '/tmp' }]])
      const ctx = makeCtx(sessions)
      const manager = ctx.sessions.sessionManager
      manager.conversationPermissionMode = createSpy(async () => 'acceptEdits')
      await conversationHandlers.resume_conversation(makeWs(), makeClient(), { conversationId, provider: 'claude-sdk' }, ctx)
      assert.deepEqual(manager.conversationPermissionMode.lastCall, [conversationId, 'claude-sdk'])
      assert.equal(manager.createSession.lastCall[0].permissionMode, 'acceptEdits')
      assert.equal(manager.createSession.lastCall[0].restorePermissionMode, true)
      manager.conversationPermissionMode = async () => undefined
      await conversationHandlers.resume_conversation(makeWs(), makeClient(), { conversationId, provider: 'claude-sdk' }, ctx)
      assert.equal('permissionMode' in manager.createSession.lastCall[0], false)
    })

    it('names a taken-over session after its first prompt instead of "Resumed"', async () => {
      const sessions = new Map()
      const session = createMockSession()
      session.resumeSessionId = '00000000-0000-0000-0000-000000000001'
      sessions.set('new-id', { session, name: 'x', cwd: '/home/user' })
      const ctx = makeCtx(sessions)
      ctx.sessions.sessionManager.createSession = createSpy(() => 'new-id')
      ctx.sessions.sessionManager.readEarlierTurns = async () => ({
        entries: [{ type: 'user_input', content: 'Polish the mobile tabs' }],
        truncated: false,
        unavailable: null,
      })

      await conversationHandlers.resume_conversation(makeWs(), makeClient(), {
        conversationId: '00000000-0000-0000-0000-000000000001',
        cwd: homedir(),
      }, ctx)

      assert.deepEqual(ctx._sent.filter(m => m.type === 'session_error'), [])
      assert.equal(ctx.sessions.sessionManager.createSession.lastCall[0].name, 'Polish the mobile tabs')
    })

    // #9747: the connection decides which account pays for the conversation.
    describe('a conversation that ran on a configured connection', () => {
      const conversationId = '00000000-0000-0000-0000-000000000001'
      const resume = async (extra, recorded) => {
        const sessions = new Map([['new-id', { session: createMockSession(), name: 'Resumed', cwd: '/tmp' }]])
        const ctx = makeCtx(sessions)
        ctx.sessions.sessionManager.createSession = createSpy(() => 'new-id')
        ctx.sessions.sessionManager.archivedConversationConnection = createSpy(() => recorded)
        await conversationHandlers.resume_conversation(makeWs(), makeClient(), { conversationId, ...extra }, ctx)
        return { ctx, created: ctx.sessions.sessionManager.createSession.lastCall?.[0], errors: ctx._sent.filter((m) => m.type === 'session_error') }
      }
      const recorded = { connectionId: 'claude-sdk-api-key', provider: 'claude-sdk' }

      it('resumes on that connection and its provider', async () => {
        const { created, errors } = await resume({}, recorded)
        assert.deepEqual(errors, [])
        assert.equal(created.provider, 'claude-sdk')
        assert.equal(created.connectionId, 'claude-sdk-api-key')
      })

      it('refuses another provider instead of moving to another account', async () => {
        const { created, errors } = await resume({ provider: 'claude-cli' }, recorded)
        assert.equal(created, undefined)
        assert.ok(errors[0].message.includes('claude-sdk-api-key'))
      })

      it('passes no connection when none was recorded', async () => {
        const { created } = await resume({}, null)
        assert.ok(!('connectionId' in created))
      })
    })

    // Issue #2904: bound-token clients get SESSION_TOKEN_MISMATCH when they
    // try to resume a conversation (which creates a new session). The error
    // payload must include the bound session's id + name so the client can
    // render an actionable remediation message, matching the create_session
    // coverage in session-handlers.test.js.
    it('rejects bound client with boundSessionId + boundSessionName in payload', async () => {
      const sessions = new Map()
      sessions.set('bound-1', { session: createMockSession(), name: 'MarchBorne', cwd: '/home/dev' })
      const ctx = makeCtx(sessions)
      const client = makeClient({ boundSessionId: 'bound-1' })

      await conversationHandlers.resume_conversation(makeWs(), client, {
        conversationId: '00000000-0000-0000-0000-000000000042',
      }, ctx)

      const [sent] = ctx._sent
      assert.equal(sent.type, 'session_error')
      assert.equal(sent.code, 'SESSION_TOKEN_MISMATCH')
      assert.equal(sent.boundSessionId, 'bound-1')
      assert.equal(sent.boundSessionName, 'MarchBorne')
    })

    it('returns null boundSessionName when the bound session is stale', async () => {
      const ctx = makeCtx() // empty sessions map
      const client = makeClient({ boundSessionId: 'sess-gone' })

      await conversationHandlers.resume_conversation(makeWs(), client, {
        conversationId: '00000000-0000-0000-0000-000000000042',
      }, ctx)

      const [sent] = ctx._sent
      assert.equal(sent.code, 'SESSION_TOKEN_MISMATCH')
      assert.equal(sent.boundSessionId, 'sess-gone')
      assert.equal(sent.boundSessionName, null)
    })

    // Issue #4931 — coverage for the resume_conversation path enabled by #4928
    //
    // Before #4928, CliSession declared `capabilities.resume = false` so the
    // handler at conversation-handlers.js:69 bailed early with "This provider
    // does not support conversation resume" whenever the active session was a
    // CLI session. PR #4928 flipped that capability to `true`, which means
    // resume_conversation now proceeds for active CLI sessions and creates a
    // brand-new CLI session with the supplied conversationId wired into the
    // spawn argv via `--resume`. The following suite pins:
    //
    //   1. The handler proceeds past the capability gate when the active
    //      session's provider declares `capabilities.resume === true` (the
    //      new CLI path; previously only SDK satisfied this).
    //   2. `createSession` is called with the exact conversationId forwarded
    //      as `resumeSessionId` — the load-bearing field that ultimately
    //      becomes `--resume <id>` in the spawned `claude -p` argv.
    //   3. The `session_switched` payload carries the resumed conversationId
    //      back to the client so the UI can render the resume marker.
    //   4. Providers that still declare `resume: false` (codex, gemini, byok,
    //      claude-tui) continue to be rejected — pinning the capability gate
    //      so a future provider change can't silently regress the contract.
    //   5. Edge cases: stale / unknown conversationId surfaces via the
    //      createSession error path (relates to #4929); malformed UUIDs are
    //      rejected at the format gate before any provider work happens.
    describe('Issue #4931 — coverage for the new CLI resume path (#4928)', () => {
      it('proceeds past the capability gate when the active session is a CLI session', async () => {
        // CliSession.capabilities.resume === true (flipped in #4928).
        // The handler must NOT short-circuit with "provider does not support
        // conversation resume" — it should proceed to create a new session.
        assert.equal(CliSession.capabilities.resume, true,
          'precondition: CliSession declares resume capability (#4928); without this the test is meaningless')

        const sessions = new Map()
        // Active session entry whose .session.constructor === CliSession.
        // The handler reads `activeEntry.session.constructor.capabilities?.resume`,
        // so the prototype's capabilities getter is what gates the call — not
        // anything on the instance. Wiring the prototype directly avoids
        // having to construct a real CliSession (which would spawn the
        // `claude` binary on test startup).
        const activeSession = createMockSession()
        Object.setPrototypeOf(activeSession, CliSession.prototype)
        sessions.set('active-cli', { session: activeSession, name: 'Active CLI', cwd: '/tmp' })

        const newSession = createMockSession()
        newSession.resumeSessionId = '00000000-0000-0000-0000-000000000abc'
        sessions.set('new-id', { session: newSession, name: 'Resumed', cwd: '/tmp' })

        const ctx = makeCtx(sessions)
        ctx.sessions.sessionManager.createSession = createSpy(() => 'new-id')
        const client = makeClient({ activeSessionId: 'active-cli' })

        await conversationHandlers.resume_conversation(makeWs(), client, {
          conversationId: '00000000-0000-0000-0000-000000000abc',
        }, ctx)

        // No "provider does not support" error.
        const errors = ctx._sent.filter(m => m.type === 'session_error')
        assert.deepEqual(errors, [],
          'CLI active session must NOT trigger the capability-gate rejection (#4928 enabled this path)')
        // createSession was actually called — handler proceeded past the gate.
        assert.equal(ctx.sessions.sessionManager.createSession.callCount, 1,
          'handler must invoke createSession when the capability check passes')
      })

      it('forwards the conversationId verbatim as resumeSessionId to createSession (--resume payload)', async () => {
        // The createSession opts.resumeSessionId is the value that flows into
        // CliSession's constructor, seeds `_sessionId`, and ultimately appears
        // as `--resume <id>` in the spawned argv (pinned end-to-end below).
        const sessions = new Map()
        const activeSession = createMockSession()
        Object.setPrototypeOf(activeSession, CliSession.prototype)
        sessions.set('active-cli', { session: activeSession, name: 'Active', cwd: '/tmp' })

        const newSession = createMockSession()
        newSession.resumeSessionId = '11111111-2222-3333-4444-555555555555'
        sessions.set('new-id', { session: newSession, name: 'Resumed', cwd: '/tmp' })

        const ctx = makeCtx(sessions)
        const captured = []
        ctx.sessions.sessionManager.createSession = createSpy((opts) => { captured.push(opts); return 'new-id' })
        const client = makeClient({ activeSessionId: 'active-cli' })

        await conversationHandlers.resume_conversation(makeWs(), client, {
          conversationId: '11111111-2222-3333-4444-555555555555',
          name: 'Custom Name',
        }, ctx)

        assert.equal(captured.length, 1)
        assert.equal(captured[0].resumeSessionId, '11111111-2222-3333-4444-555555555555',
          'createSession must receive the resume id verbatim — this becomes `--resume <id>` in the spawned argv')
        assert.equal(captured[0].name, 'Custom Name',
          'user-supplied name must propagate (resumed sessions are user-visible in the session list)')
      })

      it('end-to-end: createSession opts feed buildClaudeCliArgs → --resume <conversationId>', () => {
        // Composite assertion that pins the chain the handler enables:
        //   handler.resume_conversation
        //     → SessionManager.createSession({ resumeSessionId: <uuid> })
        //         → providerOpts.resumeSessionId
        //             → new CliSession({ resumeSessionId })  // seeds _sessionId
        //                 → start() → buildClaudeCliArgs({ resumeSessionId: _sessionId })
        //                     → argv includes ['--resume', <uuid>]
        //
        // The middle hops are already pinned by cli-session-resume.test.js +
        // session-manager.test.js; this test pins the handler-side input
        // (`resumeSessionId` in createSession opts) all the way to the spawn
        // argv, so a refactor that drops the field anywhere in the chain
        // surfaces here.
        const conversationId = '99999999-aaaa-bbbb-cccc-dddddddddddd'

        // Step 1: SessionManager forwards `resumeSessionId` into provider opts
        // unchanged (session-manager.js:646: `resumeSessionId: resumeSessionId || null`).
        const providerOpts = { resumeSessionId: conversationId }

        // Step 2: CliSession constructor seeds `_sessionId` from the opt
        // (cli-session.js:268: `this._sessionId = ... resumeSessionId : null`).
        // We don't construct a real CliSession (spawn-heavy); the contract is
        // pinned in cli-session-resume.test.js.
        const seededSessionId = providerOpts.resumeSessionId

        // Step 3: start() calls buildClaudeCliArgs with `resumeSessionId: _sessionId`
        // (cli-session.js:351).
        const args = buildClaudeCliArgs({
          model: null,
          permissionMode: 'approve',
          allowedTools: [],
          skillsText: '',
          resumeSessionId: seededSessionId,
        })

        const resumeIdx = args.indexOf('--resume')
        assert.ok(resumeIdx >= 0,
          'argv must carry --resume; without it the spawned claude subprocess starts a fresh conversation and loses the prior transcript')
        assert.equal(args[resumeIdx + 1], conversationId,
          'the --resume argument must be the exact conversationId the handler received')
      })

      it('session_switched payload echoes the resumed conversationId back to the client', async () => {
        // The dashboard reads `conversationId` from session_switched to render
        // a "resumed" badge. The handler reads it from
        // `entry.session.resumeSessionId` — which for CliSession mirrors
        // `_sessionId` (cli-session.js:324) and is seeded by the constructor
        // from the `resumeSessionId` opt.
        const sessions = new Map()
        const activeSession = createMockSession()
        Object.setPrototypeOf(activeSession, CliSession.prototype)
        sessions.set('active-cli', { session: activeSession, name: 'Active', cwd: '/tmp' })

        const resumed = createMockSession()
        resumed.resumeSessionId = '00000000-0000-0000-0000-000000000777'
        sessions.set('new-id', { session: resumed, name: 'Resumed CLI', cwd: '/home/dev' })

        const ctx = makeCtx(sessions)
        ctx.sessions.sessionManager.createSession = createSpy(() => 'new-id')
        const client = makeClient({ activeSessionId: 'active-cli' })

        await conversationHandlers.resume_conversation(makeWs(), client, {
          conversationId: '00000000-0000-0000-0000-000000000777',
        }, ctx)

        const switched = ctx._sent.find(m => m.type === 'session_switched')
        assert.ok(switched, 'session_switched must be sent on a successful resume')
        assert.equal(switched.sessionId, 'new-id')
        assert.equal(switched.name, 'Resumed CLI')
        assert.equal(switched.cwd, '/home/dev')
        assert.equal(switched.conversationId, '00000000-0000-0000-0000-000000000777',
          'session_switched.conversationId must surface the resumed id so the client can render the resume marker (matches buildClaudeCliArgs --resume value)')
      })

      it('client side-effects: activeSessionId set + subscribed to new session', async () => {
        // After a successful resume the client's active session must flip to
        // the freshly-created entry and that entry must be added to the
        // subscription set so subsequent broadcasts reach the ws.
        const sessions = new Map()
        const activeSession = createMockSession()
        Object.setPrototypeOf(activeSession, CliSession.prototype)
        sessions.set('prior-cli', { session: activeSession, name: 'Prior', cwd: '/tmp' })
        sessions.set('new-id', { session: createMockSession(), name: 'New', cwd: '/tmp' })

        const ctx = makeCtx(sessions)
        ctx.sessions.sessionManager.createSession = createSpy(() => 'new-id')
        const client = makeClient({ activeSessionId: 'prior-cli' })

        await conversationHandlers.resume_conversation(makeWs(), client, {
          conversationId: '00000000-0000-0000-0000-0000000000ff',
        }, ctx)

        assert.equal(client.activeSessionId, 'new-id',
          'active session must flip to the newly-created resumed session')
        assert.ok(client.subscribedSessionIds.has('new-id'),
          'client must be subscribed to the new session id so broadcasts reach it')
      })

      it('surfaces a session_error when createSession throws (stale / unknown id; relates to #4929)', async () => {
        // A conversationId may pass the UUID format gate but still refer to a
        // stale or never-existed conversation. SessionManager.createSession's
        // error surfaces in the catch block at conversation-handlers.js:106.
        // Until #4929 wires a structured error code, the contract is that the
        // user sees an actionable session_error rather than a crash or silent
        // success.
        //
        // IMPORTANT: do NOT pass a `cwd` here. validateCwdAllowed runs BEFORE
        // createSession (conversation-handlers.js:83-89) and a bogus cwd would
        // short-circuit on the path-hygiene check, never reaching the spy.
        // That makes the test pass vacuously (Copilot caught this on PR #4936).
        // With no cwd in the message, the handler skips the cwd guard and the
        // createSession spy is the next thing on the path — its throw is the
        // ONLY way ctx._sent ends up with a session_error.
        const sessions = new Map()
        const activeSession = createMockSession()
        Object.setPrototypeOf(activeSession, CliSession.prototype)
        sessions.set('active-cli', { session: activeSession, name: 'Active', cwd: '/tmp' })

        const ctx = makeCtx(sessions)
        const createSessionErr = new Error('Stale conversation: no transcript found for 00000000-0000-0000-0000-0000000dead0')
        ctx.sessions.sessionManager.createSession = createSpy(() => {
          throw createSessionErr
        })
        const client = makeClient({ activeSessionId: 'active-cli' })

        await conversationHandlers.resume_conversation(makeWs(), client, {
          conversationId: '00000000-0000-0000-0000-0000000dead0',
        }, ctx)

        // Pin that createSession actually ran — without this assertion a
        // future regression that re-introduces an early-return above
        // createSession (e.g. a new gate) would silently make this test
        // vacuous again.
        assert.equal(ctx.sessions.sessionManager.createSession.callCount, 1,
          'createSession must have been called so the catch-block path is exercised')
        const sessionErrors = ctx._sent.filter(m => m.type === 'session_error')
        assert.equal(sessionErrors.length, 1,
          'a single session_error must be sent when createSession throws')
        assert.match(sessionErrors[0].message, /Stale conversation/,
          'the underlying createSession error message must reach the client (#4929 will replace this with a structured error code)')
      })

      it('SDK active session (also resume: true) takes the same proceed path', async () => {
        // Parallel pinning so a future refactor that special-cased CLI vs SDK
        // can't quietly diverge — both providers have `capabilities.resume`
        // true and must reach createSession.
        assert.equal(SdkSession.capabilities.resume, true,
          'SdkSession resume capability is the reference contract; CLI now matches it (#4928)')

        const sessions = new Map()
        const activeSession = createMockSession()
        Object.setPrototypeOf(activeSession, SdkSession.prototype)
        sessions.set('active-sdk', { session: activeSession, name: 'SDK', cwd: '/tmp' })
        sessions.set('new-id', { session: createMockSession(), name: 'Resumed', cwd: '/tmp' })

        const ctx = makeCtx(sessions)
        ctx.sessions.sessionManager.createSession = createSpy(() => 'new-id')
        const client = makeClient({ activeSessionId: 'active-sdk' })

        await conversationHandlers.resume_conversation(makeWs(), client, {
          conversationId: '00000000-0000-0000-0000-000000000123',
        }, ctx)

        assert.equal(ctx.sessions.sessionManager.createSession.callCount, 1)
        const errors = ctx._sent.filter(m => m.type === 'session_error')
        assert.deepEqual(errors, [], 'SDK active session must also proceed past the capability gate')
      })

      it('a focused codex session no longer blocks resuming a Claude conversation (#9527)', async () => {
        // The capability is checked on the provider the conversation is resumed
        // ON, not on whatever session the client has focused. A Codex tab used
        // to make every Claude conversation un-resumable; it now resumes on a
        // Claude-family provider.
        assert.equal(CodexSession.capabilities.resume, false, 'precondition: codex does not support this resume')
        const sessions = new Map()
        const activeSession = createMockSession()
        Object.setPrototypeOf(activeSession, CodexSession.prototype)
        sessions.set('active-codex', { session: activeSession, name: 'Codex', cwd: '/tmp', provider: 'codex' })
        const newSession = createMockSession()
        newSession.resumeSessionId = '00000000-0000-0000-0000-000000000456'
        sessions.set('new-id', { session: newSession, name: 'Resumed', cwd: '/tmp' })

        const ctx = makeCtx(sessions)
        const captured = []
        ctx.sessions.sessionManager.createSession = createSpy((opts) => { captured.push(opts); return 'new-id' })
        const client = makeClient({ activeSessionId: 'active-codex' })

        await conversationHandlers.resume_conversation(makeWs(), client, {
          conversationId: '00000000-0000-0000-0000-000000000456',
        }, ctx)

        assert.deepEqual(ctx._sent.filter(m => m.type === 'session_error'), [])
        assert.equal(captured.length, 1)
        assert.equal(captured[0].provider, 'claude-sdk')
      })

      it('an explicitly requested provider that cannot resume (gemini) is refused before createSession', async () => {
        const ctx = makeCtx()
        ctx.sessions.sessionManager.createSession = createSpy(() => 'should-not-be-called')
        await conversationHandlers.resume_conversation(makeWs(), makeClient(), {
          conversationId: '00000000-0000-0000-0000-000000000456',
          provider: 'gemini',
        }, ctx)
        assert.equal(ctx.sessions.sessionManager.createSession.callCount, 0)
        const errors = ctx._sent.filter(m => m.type === 'session_error')
        assert.equal(errors.length, 1)
        assert.ok(/gemini cannot resume this conversation/.test(errors[0].message), errors[0].message)
      })

      it('no active session: handler skips the capability gate entirely', async () => {
        // The gate at conversation-handlers.js:68-72 only runs when
        // `client.activeSessionId` exists AND maps to a session. A fresh
        // client with no active session resumes into a new CLI session
        // (the default provider) without any capability check. This pins the
        // boundary so the gate stays narrowly scoped to the active-session
        // case and never spuriously blocks a fresh resume.
        const sessions = new Map()
        const newSession = createMockSession()
        newSession.resumeSessionId = '00000000-0000-0000-0000-0000000000aa'
        sessions.set('new-id', { session: newSession, name: 'Resumed', cwd: '/tmp' })

        const ctx = makeCtx(sessions)
        ctx.sessions.sessionManager.createSession = createSpy(() => 'new-id')
        const client = makeClient({ activeSessionId: null })

        await conversationHandlers.resume_conversation(makeWs(), client, {
          conversationId: '00000000-0000-0000-0000-0000000000aa',
        }, ctx)

        assert.equal(ctx.sessions.sessionManager.createSession.callCount, 1,
          'with no active session, the capability gate is bypassed and createSession runs')
        const switched = ctx._sent.find(m => m.type === 'session_switched')
        assert.ok(switched, 'session_switched must still be emitted')
        assert.equal(switched.conversationId, '00000000-0000-0000-0000-0000000000aa')
      })

      it('stale active session id (no map entry) skips the gate and proceeds', async () => {
        // If client.activeSessionId points at a session that was removed
        // (e.g. cleaned up between events), the handler's
        // `getSession(activeSessionId)` returns undefined → `activeEntry` is
        // falsy → the gate is skipped. This pins the safety net so a
        // race-y client state can't wedge resume requests.
        const sessions = new Map()
        sessions.set('new-id', { session: createMockSession(), name: 'Resumed', cwd: '/tmp' })

        const ctx = makeCtx(sessions)
        ctx.sessions.sessionManager.createSession = createSpy(() => 'new-id')
        const client = makeClient({ activeSessionId: 'ghost-session' })

        await conversationHandlers.resume_conversation(makeWs(), client, {
          conversationId: '00000000-0000-0000-0000-0000000000bb',
        }, ctx)

        assert.equal(ctx.sessions.sessionManager.createSession.callCount, 1,
          'stale activeSessionId must not block resume — gate skips when entry is missing')
        const errors = ctx._sent.filter(m => m.type === 'session_error')
        assert.deepEqual(errors, [])
      })
    })
  })

  // Issue #6860 (epic #6765) — read-only transcript endpoint.
  //
  // Serves a CLOSED conversation's full history straight off the persisted CLI
  // JSONL store WITHOUT createSession or any provider spawn, so it works for
  // every provider (including capabilities.resume === false ones). The reader is
  // injected via ctx.readConversationTranscript so the suite never touches the
  // real ~/.claude/projects tree.
  // #9527: taking over a conversation another app started.
  describe('resume_conversation takeover (#9527)', () => {
    const CONV = '0a1b2c3d-0000-4000-8000-00000000c0de'

    function resumable(overrides = {}) {
      const sessions = new Map()
      const newSession = createMockSession()
      newSession.resumeSessionId = CONV
      sessions.set('new-id', { session: newSession, name: 'Resumed', cwd: '/tmp' })
      const ctx = makeCtx(sessions, overrides)
      const captured = []
      ctx.sessions.sessionManager.createSession = createSpy((opts) => { captured.push(opts); return 'new-id' })
      return { ctx, captured, sessions }
    }

    it('refuses while a live Claude Code process (the desktop app) holds the conversation', async () => {
      const { ctx, captured } = resumable({ findLiveClaudeHolder: createSpy(() => ({ state: 'held', pid: 4242, host: 'claude-desktop' })) })
      await conversationHandlers.resume_conversation(makeWs(), makeClient(), { conversationId: CONV }, ctx)
      assert.equal(captured.length, 0, 'createSession must not run while another writer holds the transcript')
      const [err] = ctx._sent
      assert.equal(err.type, 'session_error')
      assert.equal(err.code, 'CONVERSATION_IN_USE')
      assert.equal(err.conversationId, CONV)
      assert.equal(err.inUseBy, 'claude-desktop')
      assert.ok(/Claude desktop app/.test(err.message), err.message)
      assert.equal(ctx.findLiveClaudeHolder.calls[0][0], CONV)
    })

    it('matches an uppercase spelling of a held conversation, and resumes the lowercase id', async () => {
      const held = createSpy((id) => (id === CONV ? { state: 'held', pid: 4242, host: 'cli' } : { state: 'free' }))
      const { ctx, captured } = resumable({ findLiveClaudeHolder: held })
      await conversationHandlers.resume_conversation(makeWs(), makeClient(), { conversationId: CONV.toUpperCase() }, ctx)
      assert.equal(captured.length, 0, 'an uppercase id must not read as a different, free conversation')
      assert.equal(ctx._sent[0].code, 'CONVERSATION_IN_USE')
      assert.equal(ctx._sent[0].conversationId, CONV)

      const free = resumable()
      await conversationHandlers.resume_conversation(makeWs(), makeClient(), { conversationId: CONV.toUpperCase() }, free.ctx)
      assert.equal(free.captured[0]?.resumeSessionId, CONV)
    })

    it('refuses when this daemon cannot say whether it holds the conversation', async () => {
      const { ctx, captured } = resumable()
      delete ctx.sessions.sessionManager.findConversationOwner
      await conversationHandlers.resume_conversation(makeWs(), makeClient(), { conversationId: CONV }, ctx)
      assert.equal(captured.length, 0)
      assert.equal(ctx._sent[0].code, 'CONVERSATION_IN_USE')
      assert.ok(/cannot list its own conversations/.test(ctx._sent[0].message), ctx._sent[0].message)
    })

    it('refuses when the registry cannot be read: unknown is never treated as free', async () => {
      const { ctx, captured } = resumable({ findLiveClaudeHolder: createSpy(() => ({ state: 'unknown', reason: 'the Claude session registry could not be listed (EACCES)' })) })
      await conversationHandlers.resume_conversation(makeWs(), makeClient(), { conversationId: CONV }, ctx)
      assert.equal(captured.length, 0)
      const [err] = ctx._sent
      assert.equal(err.code, 'CONVERSATION_IN_USE')
      assert.equal(err.inUseBy, undefined)
      assert.ok(/Cannot tell/.test(err.message) && /EACCES/.test(err.message), err.message)
    })

    it('refuses when one of this daemon\'s own sessions already runs the conversation', async () => {
      const { ctx, captured } = resumable()
      ctx.sessions.sessionManager.findConversationOwner = createSpy(() => ({ sessionId: 'sess-7', name: 'Mine', parked: false }))
      await conversationHandlers.resume_conversation(makeWs(), makeClient(), { conversationId: CONV }, ctx)
      assert.equal(captured.length, 0)
      const [err] = ctx._sent
      assert.equal(err.code, 'CONVERSATION_IN_USE')
      assert.equal(err.inUseBy, 'chroxy')
      assert.equal(err.sessionId, 'sess-7')
      assert.equal(ctx.findLiveClaudeHolder.callCount, 0, 'the daemon\'s own record answers first')
    })

    it('a lookup that throws is treated as unknown and refused', async () => {
      const { ctx, captured } = resumable({ findLiveClaudeHolder: createSpy(() => { throw new Error('boom') }) })
      await conversationHandlers.resume_conversation(makeWs(), makeClient(), { conversationId: CONV }, ctx)
      assert.equal(captured.length, 0)
      assert.equal(ctx._sent[0].code, 'CONVERSATION_IN_USE')
    })

    it('resumes when nobody holds it', async () => {
      const { ctx, captured } = resumable()
      await conversationHandlers.resume_conversation(makeWs(), makeClient(), { conversationId: CONV }, ctx)
      assert.equal(captured.length, 1)
      assert.equal(captured[0].resumeSessionId, CONV)
      assert.ok(ctx._sent.some(m => m.type === 'session_switched'))
    })

    it('keeps the focused Claude-family provider', async () => {
      const { ctx, captured, sessions } = resumable()
      sessions.set('active', { session: createMockSession(), name: 'A', cwd: '/tmp', provider: 'claude-cli' })
      await conversationHandlers.resume_conversation(makeWs(), makeClient({ activeSessionId: 'active' }), { conversationId: CONV }, ctx)
      assert.equal(captured[0].provider, 'claude-cli')
    })

    it('honours an explicitly requested Claude-family provider', async () => {
      const { ctx, captured } = resumable()
      await conversationHandlers.resume_conversation(makeWs(), makeClient(), { conversationId: CONV, provider: 'claude-cli' }, ctx)
      assert.equal(captured[0].provider, 'claude-cli')
    })

    it('never resumes on a non-Claude daemon default', async () => {
      const { ctx, captured } = resumable({ config: { provider: 'codex' } })
      await conversationHandlers.resume_conversation(makeWs(), makeClient(), { conversationId: CONV }, ctx)
      assert.equal(captured[0].provider, 'claude-sdk')
    })

    it('a non-string provider is refused', async () => {
      const { ctx, captured } = resumable()
      await conversationHandlers.resume_conversation(makeWs(), makeClient(), { conversationId: CONV, provider: 7 }, ctx)
      assert.equal(captured.length, 0)
      assert.equal(ctx._sent[0].type, 'session_error')
    })

    it('list_conversations marks conversations open elsewhere and leaves the rest alone', async () => {
      const held = '0a1b2c3d-0000-4000-8000-000000000001'
      const mine = '0a1b2c3d-0000-4000-8000-000000000002'
      const free = '0a1b2c3d-0000-4000-8000-000000000003'
      const codexSameId = '0a1b2c3d-0000-4000-8000-000000000001'
      const row = (conversationId, provider = 'claude') => ({ conversationId, provider, cwd: '/tmp', project: '-tmp', projectName: 'tmp', preview: 'p', modifiedAt: '', modifiedAtMs: 0, sizeBytes: 1 })
      const ctx = makeCtx(new Map(), {
        scanConversations: createSpy(async () => [row(held), row(mine), row(free), row(codexSameId, 'codex')]),
        readLiveClaudeHolders: createSpy(() => ({ ok: true, holders: new Map([[held, { pid: 1, host: 'cli' }]]) })),
      })
      ctx.sessions.sessionManager.findConversationOwner = createSpy((id) => (id === mine ? { sessionId: 's', name: null, parked: false } : null))
      await conversationHandlers.list_conversations(makeWs(), makeClient(), {}, ctx)
      const list = ctx._sent.find(m => m.type === 'conversations_list').conversations
      assert.deepEqual(list.map(c => [c.inUse ?? false, c.inUseBy ?? null]), [[true, 'cli'], [true, 'chroxy'], [false, null], [false, null]])
    })

    it('list_conversations marks a held conversation whatever the casing of its id', async () => {
      const id = '0a1b2c3d-0000-4000-8000-0000000000ab'
      const ctx = makeCtx(new Map(), {
        scanConversations: createSpy(async () => [{ conversationId: id.toUpperCase(), provider: 'claude', cwd: '/tmp' }]),
        readLiveClaudeHolders: createSpy(() => ({ ok: true, holders: new Map([[id, { pid: 1, host: 'cli' }]]) })),
      })
      await conversationHandlers.list_conversations(makeWs(), makeClient(), {}, ctx)
      const list = ctx._sent.find(m => m.type === 'conversations_list').conversations
      assert.equal(list[0].inUseBy, 'cli')
    })

    it('list_conversations marks nothing when the registry cannot be read', async () => {
      const id = '0a1b2c3d-0000-4000-8000-000000000001'
      const ctx = makeCtx(new Map(), {
        scanConversations: createSpy(async () => [{ conversationId: id, provider: 'claude', cwd: '/tmp' }]),
        readLiveClaudeHolders: createSpy(() => ({ ok: false, reason: 'x' })),
      })
      await conversationHandlers.list_conversations(makeWs(), makeClient(), {}, ctx)
      const list = ctx._sent.find(m => m.type === 'conversations_list').conversations
      assert.equal(list[0].inUse, undefined)
    })
  })

  describe('resume_conversation takeover of a Codex thread (#9527)', () => {
    const TID = '01a24449-d54c-79e3-ab53-5b1704740f52'
    const HOME = homedir()

    function codexCtx(overrides = {}) {
      const sessions = new Map()
      const newSession = createMockSession()
      newSession.takenOverThreadId = TID
      sessions.set('new-id', { session: newSession, name: 'Resumed', cwd: HOME })
      const ctx = makeCtx(sessions, overrides)
      const captured = []
      ctx.sessions.sessionManager.createSession = createSpy((opts) => { captured.push(opts); return 'new-id' })
      return { ctx, captured }
    }

    it('creates a codex session that takes the thread over (not a Claude resume)', async () => {
      const { ctx, captured } = codexCtx()
      await conversationHandlers.resume_conversation(makeWs(), makeClient(), { conversationId: TID, provider: 'codex', cwd: HOME }, ctx)
      assert.deepEqual(ctx._sent.filter(m => m.type === 'session_error'), [])
      assert.equal(captured.length, 1)
      assert.equal(captured[0].provider, 'codex')
      assert.equal(captured[0].takeoverThreadId, TID)
      assert.equal(captured[0].resumeSessionId, undefined)
      assert.equal(ctx._sent.find(m => m.type === 'session_switched').conversationId, TID)
    })

    it('refuses while another process holds the thread\'s writer lock', async () => {
      const { ctx, captured } = codexCtx({ findCodexThreadHolder: createSpy(async () => ({ state: 'held', pid: 9, host: 'codex' })) })
      await conversationHandlers.resume_conversation(makeWs(), makeClient(), { conversationId: TID, provider: 'codex', cwd: HOME }, ctx)
      assert.equal(captured.length, 0)
      const [err] = ctx._sent
      assert.equal(err.code, 'CONVERSATION_IN_USE')
      assert.equal(err.inUseBy, 'codex')
      assert.ok(/Codex app or CLI/.test(err.message), err.message)
      assert.equal(ctx.findLiveClaudeHolder.callCount, 0, 'a Codex thread is not looked up in the Claude registry')
    })

    it('an unavailable lock check defers to the app-server\'s own refusal', async () => {
      const { ctx, captured } = codexCtx({ findCodexThreadHolder: createSpy(async () => ({ state: 'unknown', reason: 'lsof is unavailable (ENOENT)' })) })
      await conversationHandlers.resume_conversation(makeWs(), makeClient(), { conversationId: TID, provider: 'codex', cwd: HOME }, ctx)
      assert.equal(captured.length, 1)
    })

    it('refuses when this daemon already runs the thread', async () => {
      const { ctx, captured } = codexCtx()
      ctx.sessions.sessionManager.findConversationOwner = createSpy(() => ({ sessionId: 's9', name: null, parked: false }))
      await conversationHandlers.resume_conversation(makeWs(), makeClient(), { conversationId: TID, provider: 'codex', cwd: HOME }, ctx)
      assert.equal(captured.length, 0)
      assert.equal(ctx._sent[0].inUseBy, 'chroxy')
    })

    it('refuses when another takeover of the thread started while the Codex checks ran', async () => {
      let owned = false
      const { ctx, captured } = codexCtx({ findCodexThreadHolder: createSpy(async () => { owned = true; return { state: 'free' } }) })
      ctx.sessions.sessionManager.findConversationOwner = createSpy(() => (owned ? { sessionId: 's2', name: 'Other', parked: false } : null))
      await conversationHandlers.resume_conversation(makeWs(), makeClient(), { conversationId: TID, provider: 'codex', cwd: HOME }, ctx)
      assert.equal(captured.length, 0)
      assert.equal(ctx._sent[0].code, 'CONVERSATION_IN_USE')
      assert.equal(ctx._sent[0].sessionId, 's2')
    })

    it('looks the cwd up in the Codex store when the client sent none', async () => {
      const { ctx, captured } = codexCtx({ scanCodexThreads: createSpy(async () => [{ conversationId: TID, cwd: HOME }]) })
      await conversationHandlers.resume_conversation(makeWs(), makeClient(), { conversationId: TID, provider: 'codex' }, ctx)
      assert.equal(captured[0].cwd, HOME)
    })

    it('takes over an uppercase spelling as the lowercase thread, and finds its cwd and holder', async () => {
      const holder = createSpy(async (id) => (id === TID ? { state: 'held', pid: 9, host: 'codex' } : { state: 'free' }))
      const held = codexCtx({ findCodexThreadHolder: holder })
      await conversationHandlers.resume_conversation(makeWs(), makeClient(), { conversationId: TID.toUpperCase(), provider: 'codex', cwd: HOME }, held.ctx)
      assert.equal(held.captured.length, 0)
      assert.equal(held.ctx._sent[0].inUseBy, 'codex')

      const free = codexCtx({ scanCodexThreads: createSpy(async () => [{ conversationId: TID, cwd: HOME }]) })
      await conversationHandlers.resume_conversation(makeWs(), makeClient(), { conversationId: TID.toUpperCase(), provider: 'codex' }, free.ctx)
      assert.equal(free.captured[0]?.takeoverThreadId, TID)
      assert.equal(free.captured[0]?.cwd, HOME)
    })

    it('#9541: a Codex takeover is untouched: no transcript read, nothing seeded', async () => {
      const { ctx, captured } = codexCtx()
      ctx.sessions.sessionManager.readEarlierTurns = createSpy(async () => ({ entries: [], truncated: false, unavailable: null }))
      ctx.sessions.sessionManager.seedEarlierHistory = createSpy(() => null)
      await conversationHandlers.resume_conversation(makeWs(), makeClient(), { conversationId: TID, provider: 'codex', cwd: HOME }, ctx)
      assert.equal(captured.length, 1, 'precondition: the takeover went ahead')
      assert.equal(ctx.sessions.sessionManager.readEarlierTurns.callCount, 0)
      assert.equal(ctx.sessions.sessionManager.seedEarlierHistory.callCount, 0)
    })

    it('refuses a thread that is not in the Codex store when no cwd was sent', async () => {
      const { ctx, captured } = codexCtx()
      await conversationHandlers.resume_conversation(makeWs(), makeClient(), { conversationId: TID, provider: 'codex' }, ctx)
      assert.equal(captured.length, 0)
      assert.ok(/not found in the Codex store/.test(ctx._sent[0].message))
    })

    it('list_conversations adds Codex threads, newest first, and marks the held ones', async () => {
      const T2 = '01a24449-d54c-79e3-ab53-5b1704740f53'
      const ctx = makeCtx(new Map(), {
        scanConversations: createSpy(async () => [{ conversationId: '0a1b2c3d-0000-4000-8000-000000000001', provider: 'claude', cwd: HOME, modifiedAtMs: 2 }]),
        scanCodexThreads: createSpy(async () => [
          { conversationId: TID, provider: 'codex', cwd: HOME, modifiedAtMs: 3 },
          { conversationId: T2, provider: 'codex', cwd: HOME, modifiedAtMs: 1 },
        ]),
        readHeldCodexThreads: createSpy(async () => ({ ok: true, held: new Set([T2]) })),
      })
      await conversationHandlers.list_conversations(makeWs(), makeClient(), {}, ctx)
      const list = ctx._sent.find(m => m.type === 'conversations_list').conversations
      assert.deepEqual(list.map(c => [c.provider, c.inUseBy ?? null]), [['codex', null], ['claude', null], ['codex', 'codex']])
    })

    it('list_conversations still lists Claude conversations when the Codex scan fails', async () => {
      const ctx = makeCtx(new Map(), {
        scanConversations: createSpy(async () => [{ conversationId: '0a1b2c3d-0000-4000-8000-000000000001', provider: 'claude', cwd: HOME }]),
        scanCodexThreads: createSpy(async () => { throw new Error('boom') }),
      })
      await conversationHandlers.list_conversations(makeWs(), makeClient(), {}, ctx)
      assert.equal(ctx._sent.find(m => m.type === 'conversations_list').conversations.length, 1)
    })
  })

  describe('request_conversation_transcript', () => {
    const CONV_ID = '00000000-0000-0000-0000-0000000c0ffe'

    // A real (temporary) transcript store: source resolution checks that the
    // conversation's file exists inside the store, while the reader stays injected.
    const STORE = mkdtempSync(join(tmpdir(), 'conv-handler-store-'))
    after(() => { rmSync(STORE, { recursive: true, force: true }) })
    function rec(cwd) {
      const dir = encodeProjectPath(cwd)
      mkdirSync(join(STORE, dir), { recursive: true })
      writeFileSync(join(STORE, dir, `${CONV_ID}.jsonl`), '{"type":"user"}\n'.repeat(10))
      return { conversationId: CONV_ID, provider: 'claude', cwd, sourceLocator: `${dir}/${CONV_ID}.jsonl` }
    }
    function withStore(ctx) {
      ctx.runtime.transcriptSources = [{ provider: 'claude', projectsDir: STORE }]
      return ctx
    }

    it('replays a closed conversation from disk WITHOUT spawning a provider', async () => {
      const ctx = withStore(makeCtx())
      ctx.scanConversations = createSpy(async () => [rec('/tmp/repo')])
      const transcript = [
        { type: 'user_input', content: 'hello', timestamp: 1 },
        { type: 'response', content: 'hi there', timestamp: 2 },
        { type: 'tool_use', tool: 'Bash', content: '{"command":"ls"}', timestamp: 3 },
      ]
      let readPath = null
      ctx.readConversationTranscript = createSpy(async (p) => { readPath = p; return transcript })

      await conversationHandlers.request_conversation_transcript(makeWs(), makeClient(), {
        type: 'request_conversation_transcript',
        conversationId: CONV_ID,
      }, ctx)

      // The load-bearing assertion for this slice: NO provider was spawned.
      assert.equal(ctx.sessions.sessionManager.createSession.callCount, 0,
        'read-only transcript must NEVER call createSession (no provider spawn)')

      // Wire shape mirrors request_full_history so existing renderers light up.
      const start = ctx._sent.find(m => m.type === 'history_replay_start')
      const end = ctx._sent.find(m => m.type === 'history_replay_end')
      const messages = ctx._sent.filter(m => m.type === 'message')
      assert.ok(start, 'history_replay_start must be sent')
      assert.equal(start.sessionId, CONV_ID, 'replay frames carry the conversationId as sessionId')
      assert.equal(start.fullHistory, true)
      assert.equal(start.conversationId, CONV_ID)
      assert.ok(end, 'history_replay_end must be sent')
      assert.equal(end.sessionId, CONV_ID)
      assert.deepEqual(messages.map(m => m.messageType), ['user_input', 'response', 'tool_use'])
      assert.equal(messages[2].tool, 'Bash', 'tool_use frames must carry the tool name')

      // Reader was pointed at the CLI JSONL path resolved from the recorded cwd.
      assert.equal(ctx.readConversationTranscript.callCount, 1)
      assert.match(readPath, new RegExp(`${CONV_ID}\\.jsonl$`))
      assert.match(readPath, /-tmp-repo/, 'path must encode the recorded cwd (Claude Code layout)')
    })

    // #7340: this replay frame makes both clients wipe `activeAgents` on their
    // ACTIVE session — `conversationId` is a closed transcript with no live
    // session behind it — so opening an old conversation would clear the badges
    // of subagents still running in the live one. The repair targets the active
    // session for that reason, not the conversation.
    it('re-seeds the ACTIVE session\'s live subagents, not the conversation\'s', async () => {
      const ctx = withStore(makeCtx())
      ctx.scanConversations = createSpy(async () => [rec('/tmp/repo')])
      ctx.readConversationTranscript = createSpy(async () => [])
      await conversationHandlers.request_conversation_transcript(makeWs(), makeClient({ activeSessionId: 'live-1' }), {
        type: 'request_conversation_transcript',
        conversationId: CONV_ID,
      }, ctx)

      assert.equal(ctx.transport.reseedActiveAgents.callCount, 1)
      assert.equal(ctx.transport.reseedActiveAgents.calls[0][1], 'live-1')
      const types = ctx._sent.map((m) => m.type)
      assert.ok(
        types.indexOf('__reseed') > types.indexOf('history_replay_end'),
        'the re-seed must FOLLOW the replay frames it repairs',
      )
    })

    // #7457 — this is the ONE `history_replay_end` producer that is EXEMPT from
    // the pending-question re-send, and the exemption is pinned rather than left
    // as an omission. The frames carry a conversationId in `sessionId`, which is
    // never a live session id, so both clients' `updateSession` no-ops and the
    // sweep those frames trigger touches nothing. Re-sending against the ACTIVE
    // session (the way the #7340 re-seed does) would be wrong here for the
    // opposite reason: it would inject a live prompt into a transcript view the
    // user opened read-only.
    it('does NOT re-send pending questions (a conversationId has no live session behind it)', async () => {
      const ctx = withStore(makeCtx())
      ctx.scanConversations = createSpy(async () => [rec('/tmp/repo')])
      ctx.readConversationTranscript = createSpy(async () => [])
      await conversationHandlers.request_conversation_transcript(makeWs(), makeClient({ activeSessionId: 'live-1' }), {
        type: 'request_conversation_transcript',
        conversationId: CONV_ID,
      }, ctx)

      // Positive control for the negative assertion: the handler really did run
      // its replay to completion. Without this, an early `session_error` return
      // reports the same 0 for entirely the wrong reason.
      assert.ok(
        ctx._sent.some((m) => m.type === 'history_replay_end'),
        'precondition: the transcript replay actually completed',
      )
      assert.equal(ctx.transport.resendPendingQuestions.callCount, 0)
    })

    it('re-seeds nothing when the client has no active session', async () => {
      const ctx = withStore(makeCtx())
      ctx.scanConversations = createSpy(async () => [rec('/tmp/repo')])
      ctx.readConversationTranscript = createSpy(async () => [])
      await conversationHandlers.request_conversation_transcript(makeWs(), makeClient({ activeSessionId: null }), {
        type: 'request_conversation_transcript',
        conversationId: CONV_ID,
      }, ctx)

      assert.equal(ctx.transport.reseedActiveAgents.callCount, 0)
    })

    it('sends session_error for a missing conversationId', async () => {
      const ctx = makeCtx()
      await conversationHandlers.request_conversation_transcript(makeWs(), makeClient(), {
        type: 'request_conversation_transcript',
      }, ctx)
      assert.equal(ctx._sent[0].type, 'session_error')
      assert.match(ctx._sent[0].message, /Missing conversationId/)
      assert.equal(ctx.sessions.sessionManager.createSession.callCount, 0)
    })

    it('sends session_error for an invalid conversationId format (path-traversal guard)', async () => {
      const ctx = makeCtx()
      await conversationHandlers.request_conversation_transcript(makeWs(), makeClient(), {
        type: 'request_conversation_transcript',
        conversationId: '../../etc/passwd',
      }, ctx)
      assert.equal(ctx._sent[0].type, 'session_error')
      assert.match(ctx._sent[0].message, /Invalid conversationId/)
      assert.equal(ctx.sessions.sessionManager.createSession.callCount, 0)
    })

    it('gracefully reports not-found when the conversation is not on disk (no provider spawn)', async () => {
      const ctx = makeCtx() // default scanner returns []
      ctx.readConversationTranscript = createSpy(async () => [])

      await conversationHandlers.request_conversation_transcript(makeWs(), makeClient(), {
        type: 'request_conversation_transcript',
        conversationId: CONV_ID,
      }, ctx)

      assert.equal(ctx._sent[0].type, 'session_error')
      assert.match(ctx._sent[0].message, /Conversation not found/)
      assert.equal(ctx.readConversationTranscript.callCount, 0,
        'must not attempt a disk read when the cwd can not be resolved')
      assert.equal(ctx.sessions.sessionManager.createSession.callCount, 0)
    })

    it('rejects a bound client requesting a conversation OUTSIDE its bound cwd', async () => {
      const sessions = new Map()
      sessions.set('bound-1', { session: createMockSession(), name: 'S', cwd: '/home/dev/Projects/chroxy' })
      const ctx = makeCtx(sessions)
      ctx.scanConversations = createSpy(async () => [{ conversationId: CONV_ID, provider: 'claude', cwd: '/home/dev/Projects/secret' }])
      ctx.readConversationTranscript = createSpy(async () => [{ type: 'user_input', content: 'x', timestamp: 1 }])
      const client = makeClient({ boundSessionId: 'bound-1' })

      await conversationHandlers.request_conversation_transcript(makeWs(), client, {
        type: 'request_conversation_transcript',
        conversationId: CONV_ID,
      }, ctx)

      const err = ctx._sent.find(m => m.type === 'session_error')
      assert.ok(err, 'out-of-scope request must be rejected')
      assert.match(err.message, /Not authorized/)
      assert.equal(ctx.readConversationTranscript.callCount, 0,
        'a rejected request must never read the transcript off disk')
      assert.equal(ctx.sessions.sessionManager.createSession.callCount, 0)
      assert.equal(ctx._sent.some(m => m.type === 'history_replay_start'), false)
    })

    it('allows a bound client to read a conversation WITHIN its bound cwd', async () => {
      const sessions = new Map()
      sessions.set('bound-1', { session: createMockSession(), name: 'S', cwd: '/home/dev/Projects/chroxy' })
      sessions.get('bound-1').session.resumeSessionId = CONV_ID
      const ctx = withStore(makeCtx(sessions))
      ctx.scanConversations = createSpy(async () => [rec('/home/dev/Projects/chroxy/packages/server')])
      ctx.readConversationTranscript = createSpy(async () => [{ type: 'user_input', content: 'in scope', timestamp: 1 }])
      const client = makeClient({ boundSessionId: 'bound-1' })

      await conversationHandlers.request_conversation_transcript(makeWs(), client, {
        type: 'request_conversation_transcript',
        conversationId: CONV_ID,
      }, ctx)

      assert.equal(ctx._sent.some(m => m.type === 'session_error'), false,
        'an in-scope bound read must not error')
      assert.ok(ctx._sent.find(m => m.type === 'history_replay_start'), 'in-scope read must replay')
      assert.equal(ctx.readConversationTranscript.callCount, 1)
      assert.equal(ctx.sessions.sessionManager.createSession.callCount, 0)
    })

    it('uses the authoritative recorded cwd, ignoring a spoofed in-scope cwd hint', async () => {
      // A bound client supplies a msg.cwd that IS within its scope but is NOT the
      // conversation's real recorded cwd. The recorded cwd (from the scan) must
      // win outright — the hint is ignored, so a client can't redirect the read
      // to a different (still in-scope) directory it doesn't actually own.
      const sessions = new Map()
      sessions.set('bound-1', { session: createMockSession(), name: 'S', cwd: '/home/dev/Projects/chroxy' })
      sessions.get('bound-1').session.resumeSessionId = CONV_ID
      const ctx = withStore(makeCtx(sessions))
      ctx.scanConversations = createSpy(async () => [rec('/home/dev/Projects/chroxy/real')])
      let readPath = null
      ctx.readConversationTranscript = createSpy(async (p) => {
        readPath = p
        return [{ type: 'user_input', content: 'x', timestamp: 1 }]
      })
      const client = makeClient({ boundSessionId: 'bound-1' })

      await conversationHandlers.request_conversation_transcript(makeWs(), client, {
        type: 'request_conversation_transcript',
        conversationId: CONV_ID,
        cwd: '/home/dev/Projects/chroxy/fake', // in-scope but NOT the recorded cwd
      }, ctx)

      assert.match(readPath, /-home-dev-Projects-chroxy-real/,
        'read path must derive from the recorded cwd, not the client-supplied hint')
      assert.ok(!/fake/.test(readPath),
        'the spoofed cwd hint must not influence the resolved path')
      assert.ok(ctx._sent.find(m => m.type === 'history_replay_start'), 'in-scope recorded read must replay')
      assert.equal(ctx.sessions.sessionManager.createSession.callCount, 0)
    })

    describe('a session-scoped client', () => {
      function boundCtx({ ownConversation = CONV_ID, scan = [] } = {}) {
        const sessions = new Map()
        const bound = createMockSession()
        if (ownConversation) bound.resumeSessionId = ownConversation
        sessions.set('bound-1', { session: bound, name: 'S', cwd: '/home/dev/Projects/chroxy' })
        const ctx = withStore(makeCtx(sessions))
        ctx.scanConversations = createSpy(async () => scan)
        ctx.readConversationTranscript = createSpy(async () => [{ type: 'user_input', content: 'x', timestamp: 1 }])
        return ctx
      }
      const ask = (ctx, extra = {}) => conversationHandlers.request_conversation_transcript(
        makeWs(), makeClient({ boundSessionId: 'bound-1' }),
        { type: 'request_conversation_transcript', conversationId: CONV_ID, ...extra }, ctx)

      it('is refused a sibling conversation recorded in the same directory', async () => {
        const ctx = boundCtx({ ownConversation: '11111111-1111-4111-8111-111111111111', scan: [rec('/home/dev/Projects/chroxy')] })
        await ask(ctx)
        assert.match(ctx._sent.find((m) => m.type === 'session_error')?.message ?? '', /Not authorized/)
        assert.equal(ctx.readConversationTranscript.callCount, 0)
        assert.equal(ctx._sent.some((m) => m.type === 'history_replay_start'), false)
      })

      it('is refused when the daemon does not know its session\'s conversation', async () => {
        const ctx = boundCtx({ ownConversation: null, scan: [rec('/home/dev/Projects/chroxy')] })
        await ask(ctx, { cwd: '/home/dev/Projects/chroxy' })
        assert.match(ctx._sent.find((m) => m.type === 'session_error')?.message ?? '', /Not authorized/)
        assert.equal(ctx.readConversationTranscript.callCount, 0)
      })

      it('is decided before any scan or file access', async () => {
        const ctx = boundCtx({ ownConversation: '11111111-1111-4111-8111-111111111111' })
        await ask(ctx)
        assert.equal(ctx.scanConversations.callCount, 0)
      })

      it('reads its own conversation when the scan misses, from the session\'s own directory and not a supplied hint', async () => {
        const ctx = boundCtx()
        rec('/home/dev/Projects/chroxy') // the file the session\'s own directory names
        let readPath = null
        ctx.readConversationTranscript = createSpy(async (path) => { readPath = path; return [] })
        await ask(ctx, { cwd: '/home/dev/Projects/chroxy/other' })
        assert.equal(ctx._sent.some((m) => m.type === 'session_error'), false)
        assert.ok(ctx._sent.find((m) => m.type === 'history_replay_start'))
        assert.match(readPath, /-home-dev-Projects-chroxy[/\\]/)
        assert.equal(/other/.test(readPath), false)
      })
    })

    describe('read admission', () => {
      const wsWithClose = () => {
        const ws = new EventEmitter()
        ws.readyState = 1
        ws.bufferedAmount = 0
        return ws
      }
      const gate = () => { let release; const done = new Promise((r) => { release = r }); return { done, release } }
      const settle = () => new Promise((r) => setImmediate(r))

      it('answers a connection that has too many reads outstanding with a retryable error', async () => {
        const ctx = withStore(makeCtx())
        ctx.transcriptReadLimiter = createReadLimiter({ maxConcurrent: 1, maxPerClient: 1, maxQueued: 4 })
        ctx.scanConversations = createSpy(async () => [rec('/tmp/repo')])
        const g = gate()
        ctx.readConversationTranscript = createSpy(() => g.done)
        const first = conversationHandlers.request_conversation_transcript(wsWithClose(), makeClient(), { conversationId: CONV_ID }, ctx)
        await settle()
        const secondCtxSent = ctx._sent.length
        // A different conversation id would be a different file; here the SAME
        // client asks again for another file so it needs its own slot.
        ctx.scanConversations = createSpy(async () => [rec('/tmp/repo-two')])
        await conversationHandlers.request_conversation_transcript(wsWithClose(), makeClient(), { conversationId: CONV_ID }, ctx)
        const refusal = ctx._sent.slice(secondCtxSent).find((m) => m.type === 'session_error')
        assert.equal(refusal?.code, 'TRANSCRIPT_UNAVAILABLE')
        assert.match(refusal.message, /Try again/)
        g.release()
        await first
      })

      it('shares one read between identical in-flight requests', async () => {
        const ctx = withStore(makeCtx())
        ctx.transcriptReadLimiter = createReadLimiter({ maxConcurrent: 2, maxPerClient: 2, maxQueued: 4 })
        ctx.scanConversations = createSpy(async () => [rec('/tmp/repo')])
        const g = gate()
        ctx.readConversationTranscript = createSpy(() => g.done.then(() => [{ type: 'user_input', content: 'hi', timestamp: 1 }]))
        const a = conversationHandlers.request_conversation_transcript(wsWithClose(), makeClient({ id: 'A' }), { conversationId: CONV_ID }, ctx)
        const b = conversationHandlers.request_conversation_transcript(wsWithClose(), makeClient({ id: 'B' }), { conversationId: CONV_ID }, ctx)
        await settle()
        g.release()
        await Promise.all([a, b])
        assert.equal(ctx.readConversationTranscript.callCount, 1)
        assert.equal(ctx._sent.filter((m) => m.type === 'history_replay_start').length, 2, 'both requesters are answered')
      })

      it('stops a read, and sends nothing, when the connection closes while it waits', async () => {
        const ctx = withStore(makeCtx())
        ctx.transcriptReadLimiter = createReadLimiter({ maxConcurrent: 1, maxPerClient: 2, maxQueued: 4 })
        ctx.scanConversations = createSpy(async () => [rec('/tmp/repo')])
        let aborted = false
        ctx.readConversationTranscript = createSpy((_p, _m, { signal }) => new Promise((_, reject) => {
          signal.addEventListener('abort', () => { aborted = true; reject(new Error('stopped')) })
        }))
        const ws = wsWithClose()
        const pending = conversationHandlers.request_conversation_transcript(ws, makeClient(), { conversationId: CONV_ID }, ctx)
        await settle()
        ws.emit('close')
        await pending
        assert.equal(aborted, true)
        assert.equal(ctx._sent.length, 0, 'nothing is sent to a closed connection')
      })
    })

    it('validates a client-supplied cwd fallback when the scan can not find the conversation', async () => {
      // The scan misses (empty), so the handler falls back to msg.cwd — which must
      // pass the same path-hygiene gate create/resume use. A bogus dir is rejected
      // BEFORE any disk read, and no provider is spawned.
      const ctx = makeCtx() // default scanner returns []
      ctx.readConversationTranscript = createSpy(async () => [])

      await conversationHandlers.request_conversation_transcript(makeWs(), makeClient(), {
        type: 'request_conversation_transcript',
        conversationId: CONV_ID,
        cwd: '/nonexistent/definitely/not/here',
      }, ctx)

      assert.equal(ctx._sent[0].type, 'session_error',
        'an invalid fallback cwd must be rejected by validateCwdAllowed')
      assert.equal(ctx.readConversationTranscript.callCount, 0)
      assert.equal(ctx.sessions.sessionManager.createSession.callCount, 0)
    })
  })

  describe('request_full_history', () => {
    it('sends session_error when no active session', async () => {
      const ctx = makeCtx()
      const client = makeClient({ activeSessionId: null })

      await conversationHandlers.request_full_history(makeWs(), client, {}, ctx)

      assert.equal(ctx._sent[0].type, 'session_error')
      assert.match(ctx._sent[0].message, /No active session/)
    })

    it('sends history_replay_start + history_replay_end for valid session', async () => {
      const sessions = new Map()
      sessions.set('s1', { session: createMockSession(), name: 'S', cwd: '/tmp' })
      const ctx = makeCtx(sessions)
      ctx.sessions.sessionManager.getFullHistoryAsync = createSpy(async () => ({
        entries: [{ type: 'user_input', content: 'hello', timestamp: 1 }],
        source: 'ring',
        truncated: false,
      }))
      const client = makeClient({ activeSessionId: 's1' })

      await conversationHandlers.request_full_history(makeWs(), client, {}, ctx)

      const start = ctx._sent.find(m => m.type === 'history_replay_start')
      const end = ctx._sent.find(m => m.type === 'history_replay_end')
      assert.ok(start, 'history_replay_start not sent')
      assert.ok(end, 'history_replay_end not sent')
      // #9734: the queue snapshot is requested once, for this session, after the end frame
      assert.equal(ctx.transport.sendOutgoingQueueSnapshot.callCount, 1)
      assert.equal(ctx.transport.sendOutgoingQueueSnapshot.calls[0][1], 's1')
      const types = ctx._sent.map((m) => m.type)
      assert.ok(types.indexOf('__queue_snapshot') > types.indexOf('history_replay_end'), 'the snapshot follows history_replay_end')
    })

    // #8374: the capabilities a client advertised live on its CLIENT record (the
    // handler's `client`), not on the raw socket, so the `stopped` -> `expired`
    // downgrade for a client that cannot label it must read that record.
    it('sends a stopped permission outcome as stopped only to a client that advertised the capability', async () => {
      const entry = () => ({ type: 'permission_outcome', requestId: 'p1', tool: 'Bash', description: 'ls', outcome: 'stopped', timestamp: 1, _seq: 1 })
      const run = async (clientCapabilities) => {
        const sessions = new Map()
        sessions.set('s1', { session: createMockSession(), name: 'S', cwd: '/tmp' })
        const ctx = makeCtx(sessions)
        ctx.sessions.sessionManager.getFullHistoryAsync = createSpy(async () => ({ entries: [entry()], source: 'ring', truncated: false }))
        const client = makeClient({ activeSessionId: 's1', clientCapabilities })
        await conversationHandlers.request_full_history(makeWs(), client, {}, ctx)
        return ctx._sent.find((m) => m.type === 'permission_outcome')
      }
      assert.equal((await run(new Set(['permission_outcome_stopped_v1']))).outcome, 'stopped')
      assert.equal((await run(new Set())).outcome, 'expired')
    })

    // #7340: `history_replay_start` makes both clients WIPE `activeAgents`, and
    // nothing replayed from history puts it back — a confirmed-backgrounded
    // subagent now outlives its turn, so the wipe would silently empty the badge
    // list while it is still running. The re-seed re-asserts the live set.
    it('re-seeds the session\'s live subagents after the replay', async () => {
      const sessions = new Map()
      sessions.set('s1', { session: createMockSession(), name: 'S', cwd: '/tmp' })
      const ctx = makeCtx(sessions)
      const client = makeClient({ activeSessionId: 's1' })

      await conversationHandlers.request_full_history(makeWs(), client, {}, ctx)

      assert.equal(ctx.transport.reseedActiveAgents.callCount, 1)
      assert.equal(ctx.transport.reseedActiveAgents.calls[0][1], 's1',
        'the re-seed must target the session that was just replayed')
      const types = ctx._sent.map((m) => m.type)
      assert.ok(
        types.indexOf('__reseed') > types.indexOf('history_replay_end'),
        'the re-seed must FOLLOW the replay — the client wipes on history_replay_start, so anything sent before that is erased by it',
      )
    })

    // #7457 — this handler ends with the SAME `history_replay_end` a replay
    // does, so it runs the same '(resolved)' sweep over unanswered prompts.
    // "Sync Full History" is the button a user presses BECAUSE the view looks
    // wrong; without this it resolves the very question they are blocked on.
    it("re-asserts the session's still-pending questions after the replay", async () => {
      const sessions = new Map()
      sessions.set('s1', { session: createMockSession(), name: 'S', cwd: '/tmp' })
      const ctx = makeCtx(sessions)
      const client = makeClient({ activeSessionId: 's1' })

      await conversationHandlers.request_full_history(makeWs(), client, {}, ctx)

      assert.equal(ctx.transport.resendPendingQuestions.callCount, 1)
      assert.equal(ctx.transport.resendPendingQuestions.calls[0][1], 's1',
        'the re-send must target the session that was just replayed')
      const types = ctx._sent.map((m) => m.type)
      assert.ok(
        types.indexOf('__resend_questions') > types.indexOf('history_replay_end'),
        'the re-send must FOLLOW the end frame — before it, the sweep the end frame triggers would stamp the question we just re-sent',
      )
    })

    // #8340 — the permission card has the same hole: `permission_request` is
    // transient, so a full rebuild drops it and the turn hangs at "Running...".
    it("re-asserts the session's still-pending permissions after the replay (#8340)", async () => {
      const sessions = new Map()
      sessions.set('s1', { session: createMockSession(), name: 'S', cwd: '/tmp' })
      const ctx = makeCtx(sessions)
      const client = makeClient({ activeSessionId: 's1' })

      await conversationHandlers.request_full_history(makeWs(), client, {}, ctx)

      assert.equal(ctx.transport.resendPendingPermissions.callCount, 1)
      assert.equal(ctx.transport.resendPendingPermissions.calls[0][1], 's1',
        'the re-send must target the session that was just replayed')
      const types = ctx._sent.map((m) => m.type)
      assert.ok(
        types.indexOf('__resend_permissions') > types.indexOf('history_replay_end'),
        'the re-send must FOLLOW the end frame — a card sent before it is swapped away by the rebuild',
      )
    })
  })

  describe('request_session_context', () => {
    it('sends session_error when no active session id', async () => {
      const ctx = makeCtx()

      await conversationHandlers.request_session_context(makeWs(), makeClient(), {}, ctx)

      assert.equal(ctx._sent[0].type, 'session_error')
      assert.match(ctx._sent[0].message, /No active session/)
    })

    it('sends session_context when context found', async () => {
      const ctx = makeCtx()
      ctx.sessions.sessionManager.getSessionContext = createSpy(async () => ({
        sessionId: 's1', model: 'sonnet',
      }))
      const client = makeClient({ activeSessionId: 's1' })

      await conversationHandlers.request_session_context(makeWs(), client, {}, ctx)

      assert.equal(ctx._sent[0].type, 'session_context')
      assert.equal(ctx._sent[0].sessionId, 's1')
    })

    // Issue #2912: request_session_context's SESSION_TOKEN_MISMATCH emit
    // must carry the same unified payload shape as every other site.
    it('includes boundSessionId and boundSessionName on bound-client rejection', async () => {
      const sessions = new Map([
        ['bound-1', { session: createMockSession(), name: 'BoundOne', cwd: '/tmp' }],
      ])
      const ctx = makeCtx(sessions)
      const client = makeClient({ activeSessionId: 'other', boundSessionId: 'bound-1' })

      await conversationHandlers.request_session_context(makeWs(), client, { sessionId: 'other' }, ctx)

      const [sent] = ctx._sent
      assert.equal(sent.type, 'session_error')
      assert.equal(sent.code, 'SESSION_TOKEN_MISMATCH')
      assert.equal(sent.boundSessionId, 'bound-1')
      assert.equal(sent.boundSessionName, 'BoundOne')
    })
  })

  describe('request_cost_summary', () => {
    it('sends cost_summary with totals', () => {
      const ctx = makeCtx()
      ctx.sessions.sessionManager.listSessions = createSpy(() => [
        { sessionId: 's1', name: 'S1' },
      ])
      ctx.sessions.sessionManager.getSessionCost = createSpy(() => 0.05)
      ctx.sessions.sessionManager.getTotalCost = createSpy(() => 0.05)
      ctx.sessions.sessionManager.getCostBudget = createSpy(() => 1.0)
      ctx.sessions.sessionManager.getCostByModel = createSpy(() => ({ sonnet: 0.05 }))
      ctx.sessions.sessionManager.getSpendRate = createSpy(() => 0.01)

      conversationHandlers.request_cost_summary(makeWs(), makeClient(), {}, ctx)

      assert.equal(ctx._sent[0].type, 'cost_summary')
      assert.equal(ctx._sent[0].totalCost, 0.05)
      assert.equal(ctx._sent[0].budget, 1.0)
      assert.equal(ctx._sent[0].sessions.length, 1)
    })
  })
})
