/**
 * sidebarContextMenuItems tests (#4045, #4249).
 *
 * The resumable branch is the headline coverage here — #4249 was a silent
 * dead-click bug: Sidebar fired `onContextMenu` for resumable rows but App's
 * builder returned `[]`, so SessionContextMenu rendered nothing and the
 * browser's native menu was swallowed. These tests pin that the resumable
 * branch now yields a real menu (Resume + Copy ID + Open in Finder) and
 * that activating each item invokes the matching callback.
 *
 * The `session` / `repo` branches keep their existing #4045 contracts —
 * after extracting the builder out of App.tsx the per-branch wiring is
 * unit-testable without a render tree.
 */
import { describe, it, expect, vi } from 'vitest'
import type { SessionInfo, ConversationSummary } from '@chroxy/store-core'
import {
  buildSidebarContextMenuItems,
  type BuildSidebarContextMenuItemsArgs,
} from './sidebarContextMenuItems'

function makeSession(overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    sessionId: 's1',
    name: 'Test',
    cwd: '/home/user/projects/api',
    type: 'cli',
    hasTerminal: true,
    model: null,
    permissionMode: null,
    isBusy: false,
    createdAt: Date.now(),
    conversationId: null,
    provider: 'claude-sdk',
    ...overrides,
  } as SessionInfo
}

function makeConversation(
  overrides: Partial<ConversationSummary> = {},
): ConversationSummary {
  return {
    conversationId: 'conv-123',
    project: '/home/user/projects/api',
    projectName: 'api',
    modifiedAt: '2026-03-01',
    modifiedAtMs: Date.parse('2026-03-01'),
    sizeBytes: 1024,
    preview: 'Fix auth bug',
    cwd: '/home/user/projects/api',
    ...overrides,
  }
}

function makeArgs(
  overrides: Partial<BuildSidebarContextMenuItemsArgs> = {},
): BuildSidebarContextMenuItemsArgs {
  return {
    target: { type: 'resumable', conversationId: 'conv-123' },
    sessions: [],
    conversationHistory: [makeConversation()],
    isTauri: false,
    createSession: vi.fn(),
    resumeConversation: vi.fn(),
    viewConversation: vi.fn(),
    revealInFinder: vi.fn(() => Promise.resolve()),
    onRevealError: vi.fn(),
    copyToClipboard: vi.fn(),
    openCreateSessionAt: vi.fn(),
    copySessionTranscript: vi.fn(),
    summarizeAndCreateSession: vi.fn(),
    confirmCloseSession: vi.fn(),
    requestRenameSession: vi.fn(),
    requestRenameRepo: vi.fn(),
    ...overrides,
  }
}

describe('buildSidebarContextMenuItems', () => {
  describe('resumable branch (#4249)', () => {
    it.each(['claude', 'codex'] as const)('#9651: a held %s conversation offers only read-only opening', (provider) => {
      const args = makeArgs({
        target: { type: 'resumable', conversationId: 'conv-123', provider },
        conversationHistory: [makeConversation({ provider, inUse: true, inUseBy: 'cli' })],
      })
      const items = buildSidebarContextMenuItems(args)
      expect(items.find(i => i.id === 'resume')).toBeUndefined()
      const view = items.find(i => i.id === 'view')
      expect(view?.label).toBe('View Transcript (read-only)')
      view?.onClick?.()
      expect(args.viewConversation).toHaveBeenCalledExactlyOnceWith('conv-123', '/home/user/projects/api', provider)
      expect(args.resumeConversation).not.toHaveBeenCalled()
    })

    it('returns a non-empty menu — fixes the silent dead-click', () => {
      const items = buildSidebarContextMenuItems(makeArgs())
      expect(items.length).toBeGreaterThan(0)
      // Visible items (those with onClick) must also be > 0 — empty
      // visibleItems is what SessionContextMenu uses to decide to render
      // nothing.
      const visible = items.filter(i => typeof i.onClick === 'function')
      expect(visible.length).toBeGreaterThan(0)
    })

    it('includes Resume Conversation, View Conversation, Copy Conversation ID, and Open in Finder', () => {
      const items = buildSidebarContextMenuItems(makeArgs({ isTauri: true }))
      const labels = items.map(i => i.label)
      expect(labels).toContain('Resume Conversation')
      expect(labels).toContain('View Transcript (read-only)')
      expect(labels).toContain('Copy Conversation ID')
      expect(labels).toContain('Open in Finder')
    })

    // #6863 — View Conversation must be present alongside Resume and must
    // call the RIGHT handler (viewConversation, never resumeConversation).
    it('View calls viewConversation with the conversationId and cwd from history, not resumeConversation', () => {
      const viewConversation = vi.fn()
      const resumeConversation = vi.fn()
      const items = buildSidebarContextMenuItems(
        makeArgs({
          target: { type: 'resumable', conversationId: 'conv-123' },
          conversationHistory: [makeConversation({ cwd: '/home/user/projects/web' })],
          viewConversation,
          resumeConversation,
        }),
      )
      const view = items.find(i => i.id === 'view')
      expect(view?.label).toBe('View Transcript (read-only)')
      view?.onClick?.()
      expect(viewConversation).toHaveBeenCalledWith('conv-123', '/home/user/projects/web', undefined)
      expect(resumeConversation).not.toHaveBeenCalled()
    })

    // #7828 — the provider rides with the view request, and the Resume label
    // says what it actually does for that provider.
    it('View passes the conversation provider; Resume is labelled per provider', () => {
      const viewConversation = vi.fn()
      const items = buildSidebarContextMenuItems(
        makeArgs({
          target: { type: 'resumable', conversationId: 'conv-123' },
          conversationHistory: [makeConversation({ provider: 'codex' })],
          viewConversation,
        }),
      )
      items.find(i => i.id === 'view')?.onClick?.()
      expect(viewConversation).toHaveBeenCalledWith('conv-123', '/home/user/projects/api', 'codex')
      expect(items.find(i => i.id === 'resume')?.label).toBe('Resume Codex Thread')
      expect(items.find(i => i.id === 'view')?.label).toBe('View Transcript (read-only)')
    })

    // #7828 — a provider whose conversations cannot be resumed from here gets
    // no Resume entry at all; View stays and still carries the provider.
    it('omits Resume for a provider that cannot be resumed, and keeps View with its provider', () => {
      const viewConversation = vi.fn()
      const items = buildSidebarContextMenuItems(
        makeArgs({
          target: { type: 'resumable', conversationId: 'conv-123' },
          conversationHistory: [makeConversation({ provider: 'gemini' })],
          viewConversation,
        }),
      )
      expect(items.find(i => i.id === 'resume')).toBeUndefined()
      items.find(i => i.id === 'view')?.onClick?.()
      expect(viewConversation).toHaveBeenCalledWith('conv-123', '/home/user/projects/api', 'gemini')
    })

    // #7828 — one id listed under two providers: the menu acts on the row it was
    // opened from, by id AND provider.
    it('with the same id under claude and codex, each row\'s menu is its own', () => {
      const history = [
        makeConversation({ provider: 'claude', preview: 'claude copy' }),
        makeConversation({ provider: 'codex', preview: 'codex copy', cwd: '/codex/cwd' }),
      ]
      for (const [provider, label, cwd] of [
        ['claude', 'Resume Conversation', '/home/user/projects/api'],
        ['codex', 'Resume Codex Thread', '/codex/cwd'],
      ] as const) {
        const viewConversation = vi.fn()
        const resumeConversation = vi.fn()
        const items = buildSidebarContextMenuItems(
          makeArgs({
            target: { type: 'resumable', conversationId: 'conv-123', provider },
            conversationHistory: history,
            viewConversation,
            resumeConversation,
          }),
        )
        expect(items.find(i => i.id === 'resume')?.label).toBe(label)
        items.find(i => i.id === 'view')?.onClick?.()
        expect(viewConversation).toHaveBeenCalledWith('conv-123', cwd, provider)
        items.find(i => i.id === 'resume')?.onClick?.()
        expect(resumeConversation).toHaveBeenCalledWith('conv-123', cwd, provider)
      }
    })

    it('Resume does not call viewConversation', () => {
      const viewConversation = vi.fn()
      const resumeConversation = vi.fn()
      const items = buildSidebarContextMenuItems(
        makeArgs({
          target: { type: 'resumable', conversationId: 'conv-123' },
          viewConversation,
          resumeConversation,
        }),
      )
      items.find(i => i.id === 'resume')?.onClick?.()
      expect(resumeConversation).toHaveBeenCalled()
      expect(viewConversation).not.toHaveBeenCalled()
    })

    it('View is enabled even without a resolvable cwd (works for capabilities.resume===false providers)', () => {
      const viewConversation = vi.fn()
      const items = buildSidebarContextMenuItems(
        makeArgs({
          target: { type: 'resumable', conversationId: 'unknown-conv' },
          conversationHistory: [],
          viewConversation,
        }),
      )
      const view = items.find(i => i.id === 'view')
      expect(typeof view?.onClick).toBe('function')
      view?.onClick?.()
      expect(viewConversation).toHaveBeenCalledWith('unknown-conv', undefined, undefined)
    })

    it('Resume calls resumeConversation with the conversationId and cwd from history', () => {
      const resumeConversation = vi.fn()
      const items = buildSidebarContextMenuItems(
        makeArgs({
          target: { type: 'resumable', conversationId: 'conv-123' },
          conversationHistory: [makeConversation({ cwd: '/home/user/projects/web' })],
          resumeConversation,
        }),
      )
      const resume = items.find(i => i.id === 'resume')
      resume?.onClick?.()
      expect(resumeConversation).toHaveBeenCalledWith('conv-123', '/home/user/projects/web', null)
    })

    it('Resume passes undefined cwd when conversation is not in history', () => {
      const resumeConversation = vi.fn()
      const items = buildSidebarContextMenuItems(
        makeArgs({
          target: { type: 'resumable', conversationId: 'unknown-conv' },
          conversationHistory: [],
          resumeConversation,
        }),
      )
      const resume = items.find(i => i.id === 'resume')
      // Resume should still be enabled even without history — the server
      // can fall back to the cwd recorded in the JSONL transcript.
      expect(typeof resume?.onClick).toBe('function')
      resume?.onClick?.()
      expect(resumeConversation).toHaveBeenCalledWith('unknown-conv', undefined, null)
    })

    it('Resume passes undefined cwd when conversation record has null cwd', () => {
      const resumeConversation = vi.fn()
      const items = buildSidebarContextMenuItems(
        makeArgs({
          target: { type: 'resumable', conversationId: 'conv-123' },
          conversationHistory: [makeConversation({ cwd: null })],
          resumeConversation,
        }),
      )
      items.find(i => i.id === 'resume')?.onClick?.()
      expect(resumeConversation).toHaveBeenCalledWith('conv-123', undefined, null)
    })

    it('Copy Conversation ID calls copyToClipboard with the conversationId', () => {
      const copyToClipboard = vi.fn()
      const items = buildSidebarContextMenuItems(
        makeArgs({
          target: { type: 'resumable', conversationId: 'conv-abc' },
          copyToClipboard,
        }),
      )
      items.find(i => i.id === 'copy-id')?.onClick?.()
      expect(copyToClipboard).toHaveBeenCalledWith('conv-abc')
    })

    it('Open in Finder is gated off when not running under Tauri', () => {
      const items = buildSidebarContextMenuItems(makeArgs({ isTauri: false }))
      const reveal = items.find(i => i.id === 'reveal')
      // The item still exists in the array but with no onClick —
      // SessionContextMenu filters items without an onClick at render time.
      expect(reveal).toBeDefined()
      expect(reveal?.onClick).toBeUndefined()
    })

    it('Open in Finder is gated off under Tauri when no cwd is known', () => {
      const items = buildSidebarContextMenuItems(
        makeArgs({
          isTauri: true,
          target: { type: 'resumable', conversationId: 'no-history' },
          conversationHistory: [],
        }),
      )
      const reveal = items.find(i => i.id === 'reveal')
      expect(reveal?.onClick).toBeUndefined()
    })

    it('Open in Finder calls revealInFinder with the conversation cwd when Tauri + cwd', () => {
      const revealInFinder = vi.fn(() => Promise.resolve())
      const items = buildSidebarContextMenuItems(
        makeArgs({
          isTauri: true,
          conversationHistory: [makeConversation({ cwd: '/some/path' })],
          revealInFinder,
        }),
      )
      items.find(i => i.id === 'reveal')?.onClick?.()
      expect(revealInFinder).toHaveBeenCalledWith('/some/path')
    })

    it('Open in Finder reports failure through onRevealError instead of unhandled rejection', async () => {
      const onRevealError = vi.fn()
      const revealInFinder = vi.fn(() => Promise.reject(new Error('boom')))
      const items = buildSidebarContextMenuItems(
        makeArgs({ isTauri: true, revealInFinder, onRevealError }),
      )
      items.find(i => i.id === 'reveal')?.onClick?.()
      // vi.waitFor flushes microtasks until the assertion passes; sturdier
      // than counting `await Promise.resolve()` ticks if the promise chain
      // ever grows.
      await vi.waitFor(() => {
        expect(onRevealError).toHaveBeenCalledTimes(1)
      })
      expect(onRevealError.mock.calls[0]![0]).toContain('boom')
    })

    it('returns [] when target.conversationId is missing', () => {
      // Defensive guard — the Sidebar always passes a conversationId for
      // resumable rows, but the builder should not produce a menu with
      // undefined-id items if the target is malformed.
      const items = buildSidebarContextMenuItems(
        makeArgs({
          target: { type: 'resumable' /* no conversationId */ },
        }),
      )
      expect(items).toEqual([])
    })
  })

  describe('session branch (#4045 contract)', () => {
    it('returns [] when the session id no longer matches any live session', () => {
      const items = buildSidebarContextMenuItems(
        makeArgs({
          target: { type: 'session', sessionId: 'ghost' },
          sessions: [],
        }),
      )
      expect(items).toEqual([])
    })

    it('Duplicate calls createSession with the session fields', () => {
      const createSession = vi.fn()
      const session = makeSession({ sessionId: 's42', name: 'API', worktree: true })
      const items = buildSidebarContextMenuItems(
        makeArgs({
          target: { type: 'session', sessionId: 's42' },
          sessions: [session],
          createSession,
        }),
      )
      items.find(i => i.id === 'duplicate')?.onClick?.()
      expect(createSession).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'API', cwd: '/home/user/projects/api', worktree: true }),
      )
    })

    it('#7329 — Rename is the first item and requests an inline rename of that session', () => {
      const requestRenameSession = vi.fn()
      const session = makeSession({ sessionId: 's42' })
      const items = buildSidebarContextMenuItems(
        makeArgs({
          target: { type: 'session', sessionId: 's42' },
          sessions: [session],
          requestRenameSession,
        }),
      )
      expect(items[0]?.id).toBe('rename')
      expect(items[0]?.label).toBe('Rename')
      items[0]?.onClick?.()
      expect(requestRenameSession).toHaveBeenCalledWith('s42')
    })

    it('Close calls confirmCloseSession (not destroySession directly)', () => {
      // The session-row Close goes through the App-level confirm wrapper so
      // the window.confirm prompt fires; tests pin that the builder still
      // delegates to that wrapper rather than the raw destroy action.
      const confirmCloseSession = vi.fn()
      const session = makeSession({ sessionId: 's42' })
      const items = buildSidebarContextMenuItems(
        makeArgs({
          target: { type: 'session', sessionId: 's42' },
          sessions: [session, makeSession({ sessionId: 's43' })],
          confirmCloseSession,
        }),
      )
      const close = items.find(i => i.id === 'close')
      expect(typeof close?.onClick).toBe('function')
      close?.onClick?.()
      expect(confirmCloseSession).toHaveBeenCalledWith('s42')
    })

    it('#8226 — Close is not actionable when the target is the only live session', () => {
      // The server rejects destroying the last session, so the menu must not
      // offer it (SessionContextMenu drops items whose onClick is not a function).
      const confirmCloseSession = vi.fn()
      const items = buildSidebarContextMenuItems(
        makeArgs({
          target: { type: 'session', sessionId: 's42' },
          sessions: [makeSession({ sessionId: 's42' })],
          confirmCloseSession,
        }),
      )
      const close = items.find(i => i.id === 'close')
      expect(typeof close?.onClick).not.toBe('function')
      expect(confirmCloseSession).not.toHaveBeenCalled()
    })

    it('Close item is flagged destructive with a separator above', () => {
      const session = makeSession({ sessionId: 's42' })
      const items = buildSidebarContextMenuItems(
        makeArgs({
          target: { type: 'session', sessionId: 's42' },
          sessions: [session, makeSession({ sessionId: 's43' })],
        }),
      )
      const close = items.find(i => i.id === 'close')
      expect(close?.destructive).toBe(true)
      expect(close?.separatorAbove).toBe(true)
    })

    it('#5547 — Copy transcript calls copySessionTranscript with the session id', () => {
      const copySessionTranscript = vi.fn()
      const session = makeSession({ sessionId: 's42' })
      const items = buildSidebarContextMenuItems(
        makeArgs({
          target: { type: 'session', sessionId: 's42' },
          sessions: [session],
          copySessionTranscript,
        }),
      )
      const copy = items.find(i => i.id === 'copy-transcript')
      expect(copy?.label).toBe('Copy transcript')
      copy?.onClick?.()
      expect(copySessionTranscript).toHaveBeenCalledWith('s42')
    })

    it('#5547 — Summarize calls summarizeAndCreateSession with the session id', () => {
      const summarizeAndCreateSession = vi.fn()
      const session = makeSession({ sessionId: 's42' })
      const items = buildSidebarContextMenuItems(
        makeArgs({
          target: { type: 'session', sessionId: 's42' },
          sessions: [session],
          summarizeAndCreateSession,
        }),
      )
      const summarize = items.find(i => i.id === 'summarize')
      expect(summarize?.label).toBe('Summarize & start new session')
      summarize?.onClick?.()
      expect(summarizeAndCreateSession).toHaveBeenCalledWith('s42')
    })
  })

  describe('repo branch (#4045 contract)', () => {
    it('returns [] when target.path is missing', () => {
      const items = buildSidebarContextMenuItems(
        makeArgs({ target: { type: 'repo' /* no path */ } }),
      )
      expect(items).toEqual([])
    })

    it('New Session Here calls openCreateSessionAt with the repo path', () => {
      const openCreateSessionAt = vi.fn()
      const items = buildSidebarContextMenuItems(
        makeArgs({
          target: { type: 'repo', path: '/home/user/projects/api' },
          openCreateSessionAt,
        }),
      )
      items.find(i => i.id === 'new-session')?.onClick?.()
      expect(openCreateSessionAt).toHaveBeenCalledWith('/home/user/projects/api')
    })

    it('#7330 — Rename requests the inline editor for the group path', () => {
      const requestRenameRepo = vi.fn()
      const items = buildSidebarContextMenuItems(
        makeArgs({
          target: { type: 'repo', path: '/home/user/projects/api' },
          requestRenameRepo,
        }),
      )
      const rename = items.find(i => i.id === 'rename')
      expect(rename?.label).toBe('Rename')
      rename?.onClick?.()
      expect(requestRenameRepo).toHaveBeenCalledWith('/home/user/projects/api')
    })

    it('Open in Finder is gated off when not running under Tauri', () => {
      const items = buildSidebarContextMenuItems(
        makeArgs({
          target: { type: 'repo', path: '/home/user/projects/api' },
          isTauri: false,
        }),
      )
      expect(items.find(i => i.id === 'reveal')?.onClick).toBeUndefined()
    })

    it('Open in Finder reveals the repo path under Tauri', () => {
      const revealInFinder = vi.fn(() => Promise.resolve())
      const items = buildSidebarContextMenuItems(
        makeArgs({
          target: { type: 'repo', path: '/home/user/projects/api' },
          isTauri: true,
          revealInFinder,
        }),
      )
      items.find(i => i.id === 'reveal')?.onClick?.()
      expect(revealInFinder).toHaveBeenCalledWith('/home/user/projects/api')
    })

    it('#5547 — single live session yields one Summarize item targeting it', () => {
      const summarizeAndCreateSession = vi.fn()
      const session = makeSession({ sessionId: 'only', cwd: '/home/user/projects/api' })
      const items = buildSidebarContextMenuItems(
        makeArgs({
          target: { type: 'repo', path: '/home/user/projects/api' },
          sessions: [session],
          summarizeAndCreateSession,
        }),
      )
      const summarize = items.filter(i => i.id.startsWith('summarize'))
      expect(summarize).toHaveLength(1)
      expect(summarize[0]?.id).toBe('summarize')
      summarize[0]?.onClick?.()
      expect(summarizeAndCreateSession).toHaveBeenCalledWith('only')
    })

    it('#5547 — multiple live sessions disambiguate with one item each, most-recent first', () => {
      const summarizeAndCreateSession = vi.fn()
      const older = makeSession({ sessionId: 'older', name: 'Older', cwd: '/p', lastActivityAt: 100 })
      const newer = makeSession({ sessionId: 'newer', name: 'Newer', cwd: '/p', lastActivityAt: 999 })
      const items = buildSidebarContextMenuItems(
        makeArgs({
          target: { type: 'repo', path: '/p' },
          sessions: [older, newer],
          summarizeAndCreateSession,
        }),
      )
      const summarize = items.filter(i => i.id.startsWith('summarize-'))
      expect(summarize).toHaveLength(2)
      // Most-recent first.
      expect(summarize[0]?.label).toContain('Newer')
      expect(summarize[1]?.label).toContain('Older')
      summarize[0]?.onClick?.()
      expect(summarizeAndCreateSession).toHaveBeenCalledWith('newer')
    })

    it('#5547 — no live session in the group yields no Summarize item', () => {
      const items = buildSidebarContextMenuItems(
        makeArgs({
          target: { type: 'repo', path: '/empty' },
          sessions: [makeSession({ cwd: '/elsewhere' })],
        }),
      )
      expect(items.some(i => i.id.startsWith('summarize'))).toBe(false)
    })

    // Review follow-up on PR #8180 (issuecomment-5921537989, Critical #1):
    // #8123 changed App.tsx's sidebarRepos GROUP KEY to `repoCwd || cwd`, so
    // a worktree-only group's `target.path` is the repo dir — but this
    // filter still compared against raw `s.cwd`, so `groupSessions` computed
    // to `[]` and the Summarize item silently never rendered.
    it('#8123 review — a worktree-ONLY repo group still yields a Summarize item (target.path is the repoCwd, not cwd)', () => {
      const summarizeAndCreateSession = vi.fn()
      const worktreeSession = makeSession({
        sessionId: 'wt1',
        name: 'Worktree',
        cwd: '/Users/blamechris/.chroxy/worktrees/34914672f8578ecdf71accf8f8aec47e',
        repoCwd: '/Users/blamechris/Projects/chroxy',
      })
      const items = buildSidebarContextMenuItems(
        makeArgs({
          target: { type: 'repo', path: '/Users/blamechris/Projects/chroxy' },
          sessions: [worktreeSession],
          summarizeAndCreateSession,
        }),
      )
      const summarize = items.filter(i => i.id.startsWith('summarize'))
      expect(summarize).toHaveLength(1)
      expect(summarize[0]?.id).toBe('summarize')
      summarize[0]?.onClick?.()
      expect(summarizeAndCreateSession).toHaveBeenCalledWith('wt1')
    })

    // A MIXED group (a plain session + a worktree session of the same repo)
    // must summarize BOTH — pre-fix, only the plain session ever matched
    // `s.cwd === repoPath`, so the worktree session's own conversation could
    // never be targeted from this menu even though it's visibly grouped
    // under the repo.
    it('#8123 review — a MIXED group (plain + worktree session sharing a repo) summarizes BOTH', () => {
      const summarizeAndCreateSession = vi.fn()
      const plain = makeSession({
        sessionId: 'plain',
        name: 'Plain',
        cwd: '/Users/blamechris/Projects/chroxy',
        lastActivityAt: 100,
      })
      const worktree = makeSession({
        sessionId: 'wt',
        name: 'Worktree',
        cwd: '/Users/blamechris/.chroxy/worktrees/34914672f8578ecdf71accf8f8aec47e',
        repoCwd: '/Users/blamechris/Projects/chroxy',
        lastActivityAt: 999,
      })
      const items = buildSidebarContextMenuItems(
        makeArgs({
          target: { type: 'repo', path: '/Users/blamechris/Projects/chroxy' },
          sessions: [plain, worktree],
          summarizeAndCreateSession,
        }),
      )
      const summarize = items.filter(i => i.id.startsWith('summarize-'))
      expect(summarize).toHaveLength(2)
      // Most-recent first — the worktree session is the newer one.
      expect(summarize[0]?.label).toContain('Worktree')
      expect(summarize[1]?.label).toContain('Plain')
      summarize[0]?.onClick?.()
      expect(summarizeAndCreateSession).toHaveBeenCalledWith('wt')
      summarize[1]?.onClick?.()
      expect(summarizeAndCreateSession).toHaveBeenCalledWith('plain')
    })
  })

  it('returns [] for an unknown target type', () => {
    const items = buildSidebarContextMenuItems(
      // @ts-expect-error — intentional bad type to verify the fall-through
      makeArgs({ target: { type: 'unknown' } }),
    )
    expect(items).toEqual([])
  })
})
