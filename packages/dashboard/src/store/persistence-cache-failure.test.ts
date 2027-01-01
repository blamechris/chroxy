/**
 * #8784 — a failed best-effort local cache write is reported once per failure
 * kind per page load, never thrown into the store, and never claims a save.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  CACHE_FULL_NOTICE,
  CACHE_UNAVAILABLE_NOTICE,
  classifyStorageWriteError,
  setCacheFailureSink,
  setServerScope,
  persistSessionMessages,
  persistSessionList,
  flushPendingWrites,
  clearPersistedSession,
  clearPersistedState,
  loadSessionMessages,
  _resetForTesting,
  _createDebouncedPersistForTesting,
} from './persistence'

function quotaError(): DOMException {
  return new DOMException('The quota has been exceeded.', 'QuotaExceededError')
}
function securityError(): DOMException {
  return new DOMException('The operation is insecure.', 'SecurityError')
}

const realSetItem = Storage.prototype.setItem
const SECRET_TEXT = 'private-conversation-text-xyz'
const msg = (content: string) => [{ id: 'm1', type: 'user', content } as never]

let notices: string[]
let warn: ReturnType<typeof vi.spyOn>
let setItem: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  localStorage.clear()
  _resetForTesting()
  notices = []
  setCacheFailureSink((m) => notices.push(m))
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  setItem = vi.spyOn(Storage.prototype, 'setItem')
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  _resetForTesting()
  localStorage.clear()
})

describe('classifyStorageWriteError', () => {
  it('treats a QuotaExceededError DOMException as full', () => {
    expect(classifyStorageWriteError(quotaError())).toBe('full')
  })
  it('treats Firefox NS_ERROR_DOM_QUOTA_REACHED as full', () => {
    expect(classifyStorageWriteError({ name: 'NS_ERROR_DOM_QUOTA_REACHED', code: 1014 })).toBe('full')
  })
  it('treats the legacy codes 22 and 1014 as full even with an odd name', () => {
    expect(classifyStorageWriteError({ name: 'Error', code: 22 })).toBe('full')
    expect(classifyStorageWriteError({ name: 'Error', code: 1014 })).toBe('full')
  })
  it('treats a SecurityError as unavailable', () => {
    expect(classifyStorageWriteError(securityError())).toBe('unavailable')
  })
  it('treats a generic error, a string and undefined as unavailable', () => {
    expect(classifyStorageWriteError(new Error('boom'))).toBe('unavailable')
    expect(classifyStorageWriteError('nope')).toBe('unavailable')
    expect(classifyStorageWriteError(undefined)).toBe('unavailable')
  })
})

describe('scheduled (timer) write path', () => {
  it('reports a full store once, keeps working, and floods nothing', () => {
    setItem.mockImplementation(() => { throw quotaError() })
    expect(() => {
      for (let i = 0; i < 100; i++) {
        persistSessionMessages('s1', msg(`m${i}`))
        vi.advanceTimersByTime(600)
      }
    }).not.toThrow()
    expect(notices).toEqual([CACHE_FULL_NOTICE])
    const fullWarns = warn.mock.calls.filter((c: unknown[]) => String(c[0]).includes('Local cache write failed'))
    expect(fullWarns).toHaveLength(1)
  })

  it('a hundred failures of the session-list cache add nothing after the first', () => {
    setItem.mockImplementation(() => { throw quotaError() })
    for (let i = 0; i < 100; i++) {
      persistSessionList([{ sessionId: `s${i}` } as never])
      vi.advanceTimersByTime(600)
    }
    expect(notices).toHaveLength(1)
  })
})

describe('explicit flush (scope change) path', () => {
  it.each([
    ['full', quotaError, CACHE_FULL_NOTICE],
    ['unavailable', securityError, CACHE_UNAVAILABLE_NOTICE],
  ] as const)('reports %s storage once when a scope change flushes', (_kind, makeError, notice) => {
    setServerScope('srv_A')
    setItem.mockImplementation(() => { throw makeError() })
    persistSessionMessages('s1', msg('a'))
    persistSessionList([{ sessionId: 's1' } as never])
    expect(() => setServerScope('srv_B')).not.toThrow()
    persistSessionMessages('s1', msg('b'))
    expect(() => flushPendingWrites()).not.toThrow()
    expect(notices).toEqual([notice])
  })
})

describe('successful save', () => {
  it('reports nothing and says nothing about saving', () => {
    persistSessionMessages('s1', msg('hello'))
    persistSessionList([{ sessionId: 's1' } as never])
    vi.advanceTimersByTime(600)
    expect(notices).toEqual([])
    expect(warn).not.toHaveBeenCalled()
    expect(loadSessionMessages('s1')).toHaveLength(1)
  })
})

describe('once per kind while a failing entry is still unsaved', () => {
  it('two sessions alternating (one failing, one succeeding) report once', () => {
    setItem.mockImplementation(function (this: Storage, k: string, v: string) {
      if (k.includes('messages_big')) throw quotaError()
      return realSetItem.call(this, k, v)
    })
    for (let i = 0; i < 10; i++) {
      persistSessionMessages('big', msg(`b${i}`))
      vi.advanceTimersByTime(600)
      persistSessionMessages('small', msg(`s${i}`))
      vi.advanceTimersByTime(600)
    }
    expect(notices).toEqual([CACHE_FULL_NOTICE])
    expect(warn.mock.calls.filter((c: unknown[]) => String(c[0]).includes('Local cache write failed'))).toHaveLength(1)
  })

  it('the same kind failing in messages and then the session list is still one', () => {
    setItem.mockImplementation(() => { throw quotaError() })
    persistSessionMessages('s1', msg('a'))
    vi.advanceTimersByTime(600)
    persistSessionList([{ sessionId: 's1' } as never])
    vi.advanceTimersByTime(600)
    expect(notices).toEqual([CACHE_FULL_NOTICE])
  })

  it('a quota failure then an unavailable failure give one of each', () => {
    setItem.mockImplementationOnce(() => { throw quotaError() })
    persistSessionMessages('s1', msg('a'))
    vi.advanceTimersByTime(600)
    setItem.mockImplementation(() => { throw securityError() })
    persistSessionMessages('s1', msg('b'))
    vi.advanceTimersByTime(600)
    expect(notices).toEqual([CACHE_FULL_NOTICE, CACHE_UNAVAILABLE_NOTICE])
  })

  it('a throwing sink never reaches the caller', () => {
    setCacheFailureSink(() => { throw new Error('sink broke') })
    setItem.mockImplementation(() => { throw quotaError() })
    persistSessionMessages('s1', msg('a'))
    expect(() => vi.advanceTimersByTime(600)).not.toThrow()
  })
})

describe('diagnostic content', () => {
  it('never contains stored content, in the notice or the console warning', () => {
    setItem.mockImplementation(() => { throw new DOMException(`${SECRET_TEXT} quota`, 'QuotaExceededError') })
    persistSessionMessages('s1', msg(SECRET_TEXT))
    vi.advanceTimersByTime(600)
    expect(notices.join('\n').includes(SECRET_TEXT)).toBe(false)
    expect(warn.mock.calls.map((c: unknown[]) => c.join(' ')).join('\n').includes(SECRET_TEXT)).toBe(false)
    expect(warn).toHaveBeenCalledTimes(1)
  })
})

// #9699 — a failed write keeps the newest state and retries it; nothing is lost
// to a consumed callback, and a success re-arms the notice.
const both: Array<[string, () => Error, string]> = [
  ['full', quotaError, CACHE_FULL_NOTICE],
  ['unavailable', securityError, CACHE_UNAVAILABLE_NOTICE],
]
describe.each(both)('retry against the latest state (%s)', (_kind, makeErr, notice) => {
  function failingStorage() {
    let failing = true
    setItem.mockImplementation(function (this: Storage, k: string, v: string) {
      if (failing) throw makeErr()
      return realSetItem.call(this, k, v)
    })
    return { recover: () => { failing = false } }
  }

  it('a debounced write that failed is written by the next flush, with the newest state', () => {
    const s = failingStorage()
    persistSessionMessages('s1', msg('old'))
    vi.advanceTimersByTime(600)
    expect(notices).toEqual([notice])
    expect(loadSessionMessages('s1')).toEqual([])
    persistSessionMessages('s1', msg('newest'))
    s.recover()
    flushPendingWrites()
    expect(loadSessionMessages('s1')).toEqual(msg('newest'))
  })

  it('a flush after the failed write, with no new schedule, still writes the state', () => {
    const s = failingStorage()
    persistSessionMessages('s1', msg('only'))
    vi.advanceTimersByTime(600)
    s.recover()
    flushPendingWrites()
    expect(loadSessionMessages('s1')).toEqual(msg('only'))
  })

  it('a scope-change flush that failed is retried into the OLD scope, not the new one', () => {
    setServerScope('srv_A')
    const s = failingStorage()
    persistSessionMessages('s1', msg('a-state'))
    setServerScope('srv_B')
    expect(notices).toEqual([notice])
    s.recover()
    flushPendingWrites()
    setServerScope('srv_A')
    expect(loadSessionMessages('s1')).toEqual(msg('a-state'))
    setServerScope('srv_B')
    expect(loadSessionMessages('s1')).toEqual([])
  })

  it('a failed session-list write is retried on flush', () => {
    const s = failingStorage()
    persistSessionList([{ sessionId: 's1' } as never])
    vi.advanceTimersByTime(600)
    s.recover()
    flushPendingWrites()
    expect(localStorage.getItem('chroxy_persist_session_list')).toContain('s1')
  })

  it('keeps the last good cache while writes fail and sends nothing', () => {
    persistSessionMessages('s1', msg('good'))
    vi.advanceTimersByTime(600)
    failingStorage()
    persistSessionMessages('s1', msg('fails'))
    vi.advanceTimersByTime(600)
    expect(loadSessionMessages('s1')).toEqual(msg('good'))
  })

  it('after a success a later failure of the same kind shows the notice again', () => {
    const s = failingStorage()
    persistSessionMessages('s1', msg('1'))
    vi.advanceTimersByTime(600)
    s.recover()
    flushPendingWrites()
    expect(notices).toEqual([notice])
    setItem.mockImplementation(() => { throw makeErr() })
    persistSessionMessages('s1', msg('2'))
    vi.advanceTimersByTime(600)
    expect(notices).toEqual([notice, notice])
  })
})

describe('timed retry after a full store', () => {
  it('writes the newest state once space returns, without any new change', () => {
    let failing = true
    setItem.mockImplementation(function (this: Storage, k: string, v: string) {
      if (failing) throw quotaError()
      return realSetItem.call(this, k, v)
    })
    persistSessionMessages('s1', msg('keep me'))
    vi.advanceTimersByTime(600)
    failing = false
    vi.advanceTimersByTime(3000)
    expect(loadSessionMessages('s1')).toEqual(msg('keep me'))
  })

  it('stops retrying after a few attempts', () => {
    setItem.mockImplementation(() => { throw quotaError() })
    persistSessionMessages('s1', msg('x'))
    vi.advanceTimersByTime(600)
    vi.advanceTimersByTime(120000)
    const calls = setItem.mock.calls.length
    vi.advanceTimersByTime(600000)
    expect(setItem.mock.calls.length).toBe(calls)
  })
})

describe('clearing drops unsaved state (#9699)', () => {
  function failThenRecover() {
    let failing = true
    setItem.mockImplementation(function (this: Storage, k: string, v: string) {
      if (failing) throw quotaError()
      return realSetItem.call(this, k, v)
    })
    return () => { failing = false }
  }
  const keyOf = (id: string) => Object.keys(localStorage).filter((k) => k.includes(id))

  it('clearPersistedSession: a failed write is not resurrected by retry or flush', () => {
    const recover = failThenRecover()
    persistSessionMessages('s1', msg('gone'))
    vi.advanceTimersByTime(600)
    clearPersistedSession('s1')
    expect(vi.getTimerCount()).toBe(0) // retry timer cancelled with nothing left
    recover()
    vi.advanceTimersByTime(60000)
    flushPendingWrites()
    vi.advanceTimersByTime(60000)
    expect(keyOf('s1')).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('clearPersistedSession drops a write that failed before any scope was set', () => {
    const recover = failThenRecover()
    persistSessionMessages('s1', msg('gone'))
    vi.advanceTimersByTime(600)
    setServerScope('srv_A')
    clearPersistedSession('s1')
    recover()
    vi.advanceTimersByTime(60000)
    flushPendingWrites()
    vi.advanceTimersByTime(60000)
    expect(keyOf('s1')).toEqual([])
    expect(loadSessionMessages('s1')).toEqual([])
  })

  it('clearPersistedState (scoped): a failed write and the session list stay absent', () => {
    setServerScope('srv_A')
    const recover = failThenRecover()
    persistSessionMessages('s1', msg('gone'))
    persistSessionList([{ sessionId: 's1' } as never])
    vi.advanceTimersByTime(600)
    clearPersistedState()
    recover()
    vi.advanceTimersByTime(60000)
    flushPendingWrites()
    expect(localStorage.length).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('clearPersistedState (unscoped) also drops unsaved entries', () => {
    const recover = failThenRecover()
    persistSessionMessages('s1', msg('gone'))
    vi.advanceTimersByTime(600)
    clearPersistedState()
    recover()
    vi.advanceTimersByTime(60000)
    flushPendingWrites()
    expect(keyOf('s1')).toEqual([])
  })

  it('a debounced write scheduled before the clear does not land after it', () => {
    persistSessionMessages('s1', msg('pending'))
    clearPersistedSession('s1')
    vi.advanceTimersByTime(600)
    expect(keyOf('s1')).toEqual([])
    persistSessionMessages('s2', msg('pending'))
    persistSessionList([{ sessionId: 's2' } as never])
    clearPersistedState()
    vi.advanceTimersByTime(600)
    flushPendingWrites()
    expect(localStorage.length).toBe(0)
  })

  it('clearing one session leaves another unsaved entry retrying', () => {
    const recover = failThenRecover()
    persistSessionMessages('s1', msg('gone'))
    persistSessionMessages('s2', msg('stays'))
    vi.advanceTimersByTime(600)
    clearPersistedSession('s1')
    recover()
    vi.advanceTimersByTime(3000)
    expect(keyOf('s1')).toEqual([])
    expect(loadSessionMessages('s2')).toEqual(msg('stays'))
  })
})

describe('notice re-arm and retry reset on every exit path (#9699)', () => {
  it('re-arms after the failing entry is cleared', () => {
    setItem.mockImplementation(() => { throw quotaError() })
    persistSessionMessages('s1', msg('a'))
    vi.advanceTimersByTime(600)
    expect(notices).toHaveLength(1)
    clearPersistedSession('s1')
    persistSessionMessages('s2', msg('b'))
    vi.advanceTimersByTime(600)
    expect(notices).toHaveLength(2)
  })

  it('an unserialisable value leaving the entry re-arms the kind', () => {
    setItem.mockImplementation(() => { throw quotaError() })
    persistSessionMessages('s1', msg('a'))
    vi.advanceTimersByTime(600)
    expect(notices).toHaveLength(1)
    const cyc: Record<string, unknown> = {}
    cyc.self = cyc
    persistSessionMessages('s1', [cyc as never])
    vi.advanceTimersByTime(600)
    persistSessionMessages('s2', msg('b'))
    vi.advanceTimersByTime(600)
    expect(notices).toHaveLength(2)
  })

  it('stays suppressed while one of two failed entries is still failing', () => {
    const failing = new Set(['s1', 's2'])
    setItem.mockImplementation(function (this: Storage, k: string, v: string) {
      if ([...failing].some((id) => k.includes(id))) throw quotaError()
      return realSetItem.call(this, k, v)
    })
    persistSessionMessages('s1', msg('a'))
    persistSessionMessages('s2', msg('b'))
    vi.advanceTimersByTime(600)
    expect(notices).toHaveLength(1)
    failing.delete('s1')
    vi.advanceTimersByTime(3000)
    expect(loadSessionMessages('s1')).toEqual(msg('a'))
    persistSessionMessages('s3', msg('c'))
    failing.add('s3')
    vi.advanceTimersByTime(600)
    expect(notices).toHaveLength(1)
  })
})

describe('retained failed state is bounded (#9699)', () => {
  it('a failed write retains the trimmed, image-stripped snapshot, not the caller array', () => {
    let failing = true
    setItem.mockImplementation(function (this: Storage, k: string, v: string) {
      if (failing) throw quotaError()
      return realSetItem.call(this, k, v)
    })
    const big = Array.from({ length: 500 }, (_, i) => ({ id: `m${i}`, type: 'user', content: `c${i}` }) as never)
    persistSessionMessages('s1', big)
    vi.advanceTimersByTime(600)
    big.length = 0 // mutating the caller's array must not affect the retained state
    failing = false
    vi.advanceTimersByTime(3000)
    const loaded = loadSessionMessages('s1')
    expect(loaded).toHaveLength(100)
    expect((loaded[99] as { id: string }).id).toBe('m499')
  })
})

describe('coalescing and unavailable', () => {
  it('a long burst writes at most once per 500 ms window and ends on the last state', () => {
    for (let i = 0; i < 100; i++) {
      persistSessionMessages('s1', msg(`m${i}`))
      vi.advanceTimersByTime(10) // 1000 ms total
    }
    vi.advanceTimersByTime(600)
    const writes = setItem.mock.calls.filter((c: unknown[]) => String(c[0]).includes('messages_s1'))
    expect(writes.length).toBeLessThanOrEqual(3)
    expect(writes.length).toBeGreaterThanOrEqual(1)
    expect(loadSessionMessages('s1')).toEqual(msg('m99'))
  })

  it('many changes inside one window give exactly one write', () => {
    for (let i = 0; i < 20; i++) {
      persistSessionMessages('s1', msg(`m${i}`))
      vi.advanceTimersByTime(10)
    }
    vi.advanceTimersByTime(600)
    expect(setItem.mock.calls.filter((c: unknown[]) => String(c[0]).includes('messages_s1'))).toHaveLength(1)
    expect(loadSessionMessages('s1')).toEqual(msg('m19'))
  })

  it('unavailable storage schedules no retry timer', () => {
    setItem.mockImplementation(() => { throw securityError() })
    persistSessionMessages('s1', msg('a'))
    vi.advanceTimersByTime(600)
    expect(notices).toEqual([CACHE_UNAVAILABLE_NOTICE])
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('review fixes (#9699)', () => {
  function failing() {
    let on = true
    setItem.mockImplementation(function (this: Storage, k: string, v: string) {
      if (on) throw quotaError()
      return realSetItem.call(this, k, v)
    })
    return () => { on = false }
  }

  it('clearing scope "a" leaves "ab" and "a_x" entries pending and written', () => {
    const recover = failing()
    for (const sc of ['ab', 'a_x', 'a']) {
      setServerScope(sc)
      persistSessionMessages('s1', msg(`in-${sc}`))
      persistSessionList([{ sessionId: 's1' } as never])
      vi.advanceTimersByTime(600)
    }
    clearPersistedState() // scope "a"
    recover()
    flushPendingWrites()
    expect(localStorage.getItem('chroxy_persist_ab_messages_s1')).toContain('in-ab')
    expect(localStorage.getItem('chroxy_persist_a_x_messages_s1')).toContain('in-a_x')
    expect(localStorage.getItem('chroxy_persist_a_messages_s1')).toBeNull()
  })

  it.each(['before', 'after'])('clearing srv_A keeps srv_A_extra when storage recovers %s the switch (#10337)', (when) => {
    const recover = failing()
    setServerScope('srv_A_extra')
    persistSessionMessages('s1', msg('keep'))
    vi.advanceTimersByTime(600)
    if (when === 'before') recover()
    setServerScope('srv_A')
    if (when === 'before') expect(localStorage.getItem('chroxy_persist_srv_A_extra_messages_s1')).toContain('keep')
    clearPersistedState()
    if (when === 'after') recover()
    flushPendingWrites()
    expect(localStorage.getItem('chroxy_persist_srv_A_extra_messages_s1')).toContain('keep')
  })

  it('clearPersistedSession matches the exact scope and session', () => {
    const recover = failing()
    setServerScope('a_x')
    persistSessionMessages('s1', msg('other'))
    vi.advanceTimersByTime(600)
    setServerScope('a')
    clearPersistedSession('s1')
    recover()
    flushPendingWrites()
    expect(localStorage.getItem('chroxy_persist_a_x_messages_s1')).toContain('other')
  })

  it('leaves no retry timer after success, unserialisable and build-error exits', () => {
    const cyc: Record<string, unknown> = {}
    cyc.self = cyc
    for (const exit of ['success', 'unserialisable', 'build-error'] as const) {
      _resetForTesting()
      setCacheFailureSink((m) => notices.push(m))
      const recover = failing()
      persistSessionMessages('s1', msg('a'))
      vi.advanceTimersByTime(600)
      expect(vi.getTimerCount()).toBe(1) // retry armed
      if (exit === 'success') recover()
      if (exit === 'unserialisable') persistSessionMessages('s1', [cyc as never])
      if (exit === 'build-error') {
        persistSessionMessages('s1', new Proxy([], { get() { throw new Error('x') } }) as never)
      }
      flushPendingWrites()
      // jsdom may queue a 0 ms storage-event timer on a successful write; a retry is >= 2 s.
      vi.advanceTimersByTime(1)
      expect(vi.getTimerCount(), exit).toBe(0)
    }
  })

  it('full -> unavailable -> success -> full gives three notices', () => {
    let err: () => DOMException = quotaError
    let ok = false
    setItem.mockImplementation(function (this: Storage, k: string, v: string) {
      if (!ok) throw err()
      return realSetItem.call(this, k, v)
    })
    persistSessionMessages('s1', msg('a'))
    vi.advanceTimersByTime(600)
    err = securityError
    flushPendingWrites()
    ok = true
    flushPendingWrites()
    ok = false
    err = quotaError
    persistSessionMessages('s1', msg('b'))
    vi.advanceTimersByTime(600)
    expect(notices).toEqual([CACHE_FULL_NOTICE, CACHE_UNAVAILABLE_NOTICE, CACHE_FULL_NOTICE])
  })

  it('a tagged cancel leaves another key\'s scheduled write alone', () => {
    const p = _createDebouncedPersistForTesting(500)
    const ran: string[] = []
    p.schedule(() => ran.push('B'), 'keyB')
    p.cancel('keyA')
    vi.advanceTimersByTime(600)
    expect(ran).toEqual(['B'])
    p.schedule(() => ran.push('A'), 'keyA')
    p.cancel('keyA')
    vi.advanceTimersByTime(600)
    expect(ran).toEqual(['B'])
  })

  it('a newer persistSessionMessages after a failure is what the retry writes', () => {
    const recover = failing()
    persistSessionMessages('s1', msg('old'))
    vi.advanceTimersByTime(600)
    persistSessionMessages('s1', msg('newer'))
    recover()
    vi.advanceTimersByTime(3000)
    expect(loadSessionMessages('s1')).toEqual(msg('newer'))
  })
})
