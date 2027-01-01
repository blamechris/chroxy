/**
 * Server-scoped persistence tests (#1647)
 *
 * Verifies that session data is isolated per server ID,
 * preventing data loss when switching between servers.
 */
import { describe, it, expect, beforeEach } from 'vitest'
import {
  setServerScope,
  persistActiveSession,
  persistSessionMessages,
  persistSessionList,
  persistSessionTabOrder,
  persistSidebarRepoOrder,
  persistSidebarSessionOrder,
  persistSidebarRepoNames,
  loadPersistedState,
  loadSessionMessages,
  loadSessionList,
  clearPersistedState,
  flushPendingWrites,
  persistViewMode,
  _resetForTesting,
} from './persistence'


beforeEach(() => {
  localStorage.clear()
  _resetForTesting()
  setServerScope(null)
})

describe('server-scoped persistence (#1647)', () => {
  it('isolates active session by server', () => {
    setServerScope('srv_A')
    persistActiveSession('session-1')

    setServerScope('srv_B')
    persistActiveSession('session-2')

    // Load from server A
    setServerScope('srv_A')
    const stateA = loadPersistedState()
    expect(stateA.activeSessionId).toBe('session-1')

    // Load from server B
    setServerScope('srv_B')
    const stateB = loadPersistedState()
    expect(stateB.activeSessionId).toBe('session-2')
  })

  it('isolates session messages by server', () => {
    setServerScope('srv_A')
    persistSessionMessages('s1', [{ id: 'msg-1', type: 'user', content: 'hello A' } as never])
    flushPendingWrites()

    setServerScope('srv_B')
    persistSessionMessages('s1', [{ id: 'msg-2', type: 'user', content: 'hello B' } as never])
    flushPendingWrites()

    setServerScope('srv_A')
    const msgsA = loadSessionMessages('s1')
    expect(msgsA).toHaveLength(1)
    expect(msgsA[0]!.content).toBe('hello A')

    setServerScope('srv_B')
    const msgsB = loadSessionMessages('s1')
    expect(msgsB).toHaveLength(1)
    expect(msgsB[0]!.content).toBe('hello B')
  })

  it('isolates session list by server', () => {
    setServerScope('srv_A')
    persistSessionList([{ id: 's1', name: 'Session A' } as never])
    flushPendingWrites()

    setServerScope('srv_B')
    persistSessionList([{ id: 's2', name: 'Session B' } as never])
    flushPendingWrites()

    setServerScope('srv_A')
    const listA = loadSessionList()
    expect(listA).toHaveLength(1)
    expect((listA[0] as { name: string }).name).toBe('Session A')

    setServerScope('srv_B')
    const listB = loadSessionList()
    expect(listB).toHaveLength(1)
    expect((listB[0] as { name: string }).name).toBe('Session B')
  })

  it('clearPersistedState only clears current server scope', () => {
    setServerScope('srv_A')
    persistActiveSession('session-A')

    setServerScope('srv_B')
    persistActiveSession('session-B')

    // Clear server B
    clearPersistedState()

    // Server A data should survive
    setServerScope('srv_A')
    const stateA = loadPersistedState()
    expect(stateA.activeSessionId).toBe('session-A')

    // Server B data should be gone
    setServerScope('srv_B')
    const stateB = loadPersistedState()
    expect(stateB.activeSessionId).toBeNull()
  })

  it('preserves global settings (view mode) across server switches', () => {
    persistViewMode('terminal')

    setServerScope('srv_A')
    const stateA = loadPersistedState()
    expect(stateA.viewMode).toBe('terminal')

    setServerScope('srv_B')
    const stateB = loadPersistedState()
    expect(stateB.viewMode).toBe('terminal')
  })

  it('falls back to unscoped keys when no server scope set', () => {
    // Simulate legacy unscoped data
    setServerScope(null)
    persistActiveSession('legacy-session')

    const state = loadPersistedState()
    expect(state.activeSessionId).toBe('legacy-session')
  })
})

describe('exact server cache clearing (#10337)', () => {
  it('clears tab and sidebar preferences only on the selected server', () => {
    for (const scope of ['a_x', 'a']) {
      setServerScope(scope)
      persistSessionTabOrder(['s_1'])
      persistSidebarRepoOrder(['repo'])
      persistSidebarSessionOrder({ repo: ['s_1'] })
      persistSidebarRepoNames({ repo: scope })
    }
    clearPersistedState()
    for (const suffix of ['session_tab_order', 'sidebar_repo_order', 'sidebar_session_order', 'sidebar_repo_names']) {
      expect(localStorage.getItem(`chroxy_persist_a_${suffix}`)).toBeNull()
      expect(localStorage.getItem(`chroxy_persist_a_x_${suffix}`)).not.toBeNull()
    }
    setServerScope('a_x')
    clearPersistedState()
    expect(localStorage.length).toBe(0)
  })

  it('leaves unknown keys and keys with two possible owners untouched', () => {
    const keys = [
      'chroxy_persist_a_messages_x_messages_s_1',
      'chroxy_persist_a_messages_x_session_list',
      'chroxy_persist_messages_x_messages_s_1',
      'chroxy_persist_a_unknown',
    ]
    for (const key of keys) localStorage.setItem(key, '[]')
    for (const scope of ['a', 'a_messages_x', 'messages_x', '']) {
      setServerScope(scope)
      clearPersistedState()
      for (const key of keys) expect(localStorage.getItem(key), key).toBe('[]')
    }
  })

  it('keeps legacy reads and clears migrated messages without needing a cached roster', () => {
    const messages = [{ id: 'm', type: 'response' as const, content: 'legacy', timestamp: 1 }]
    persistSessionMessages('s_1', messages)
    setServerScope('a')
    clearPersistedState()
    setServerScope('a_x')
    expect(loadSessionMessages('s_1')).toEqual(messages)
    expect(localStorage.getItem('chroxy_persist_messages_s_1')).toBeNull()
    clearPersistedState()
    expect(loadSessionMessages('s_1')).toEqual([])
  })
})

describe('debounce race condition (#1689)', () => {
  it('debounced session list writes land in the correct scope', () => {
    setServerScope('srv_A')
    persistSessionList([{ id: 's1', name: 'List A' } as never])

    // Switch scope before debounce fires — setServerScope flushes pending writes
    setServerScope('srv_B')
    persistSessionList([{ id: 's2', name: 'List B' } as never])
    flushPendingWrites()

    setServerScope('srv_A')
    const listA = loadSessionList()
    expect(listA).toHaveLength(1)
    expect((listA[0] as { name: string }).name).toBe('List A')

    setServerScope('srv_B')
    const listB = loadSessionList()
    expect(listB).toHaveLength(1)
    expect((listB[0] as { name: string }).name).toBe('List B')
  })

  it('debounced message writes land in the correct scope', () => {
    setServerScope('srv_A')
    persistSessionMessages('s1', [{ id: 'msg-A', type: 'user', content: 'A' } as never])

    // Switch scope before debounce fires — setServerScope flushes pending writes
    setServerScope('srv_B')
    persistSessionMessages('s1', [{ id: 'msg-B', type: 'user', content: 'B' } as never])
    flushPendingWrites()

    setServerScope('srv_A')
    const msgsA = loadSessionMessages('s1')
    expect(msgsA).toHaveLength(1)
    expect(msgsA[0]!.content).toBe('A')

    setServerScope('srv_B')
    const msgsB = loadSessionMessages('s1')
    expect(msgsB).toHaveLength(1)
    expect(msgsB[0]!.content).toBe('B')
  })
})

describe('setServerScope flushes pending writes (#1689)', () => {
  it('flushing on scope change writes immediately', () => {
    setServerScope('srv_A')
    persistSessionList([{ id: 's1', name: 'pending-list' } as never])

    // Scope change should flush — data written immediately
    setServerScope('srv_B')

    // Verify the data landed in server A's scope
    const key = 'chroxy_persist_srv_A_session_list'
    expect(localStorage.getItem(key)).toContain('pending-list')
  })
})

describe('flushPendingWrites (#1689)', () => {
  it('flushes all pending debounced writes synchronously', () => {
    setServerScope('srv_A')
    persistSessionList([{ id: 's1', name: 'flush-list' } as never])

    // Flush without waiting for timers
    flushPendingWrites()

    expect(loadSessionList()).toHaveLength(1)
  })
})
