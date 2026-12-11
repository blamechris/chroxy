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
  loadSessionMessages,
  _resetForTesting,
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
  it('reports unavailable storage once when a scope change flushes', () => {
    setServerScope('srv_A')
    setItem.mockImplementation(() => { throw securityError() })
    persistSessionMessages('s1', msg('a'))
    persistSessionList([{ sessionId: 's1' } as never])
    expect(() => setServerScope('srv_B')).not.toThrow()
    persistSessionMessages('s1', msg('b'))
    expect(() => flushPendingWrites()).not.toThrow()
    expect(notices).toEqual([CACHE_UNAVAILABLE_NOTICE])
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

describe('once per kind, no re-arm', () => {
  it('fail, succeed, fail again gives one warning and one notice in total', () => {
    let failing = true
    setItem.mockImplementation(function (this: Storage, k: string, v: string) {
      if (failing) throw quotaError()
      return realSetItem.call(this, k, v)
    })
    persistSessionMessages('s1', msg('1'))
    vi.advanceTimersByTime(600)
    failing = false
    persistSessionMessages('s1', msg('2'))
    vi.advanceTimersByTime(600)
    failing = true
    persistSessionMessages('s1', msg('3'))
    vi.advanceTimersByTime(600)
    expect(notices).toEqual([CACHE_FULL_NOTICE])
    expect(warn.mock.calls.filter((c: unknown[]) => String(c[0]).includes('Local cache write failed'))).toHaveLength(1)
  })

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
