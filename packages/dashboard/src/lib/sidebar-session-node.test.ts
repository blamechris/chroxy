import { describe, it, expect } from 'vitest'
import type { SessionInfo } from '@chroxy/store-core'
import { toActiveSessionNode } from './sidebar-session-node'

const session: SessionInfo = {
  sessionId: 's1',
  name: 'one',
  cwd: '/tmp',
  type: 'cli',
  hasTerminal: false,
  model: null,
  permissionMode: null,
  isBusy: false,
  createdAt: 0,
  conversationId: null,
  provider: 'claude-sdk',
  billingClass: 'subscription',
}

describe('toActiveSessionNode (#8624)', () => {
  it('carries provider and billingClass so the cost badge can label its figure', () => {
    const node = toActiveSessionNode(session, 'idle', null)
    expect(node.provider).toBe('claude-sdk')
    expect(node.billingClass).toBe('subscription')
  })

  it('leaves billingClass undefined for a server that omits it', () => {
    const { billingClass: _omit, ...rest } = session
    expect(toActiveSessionNode(rest, 'idle', null).billingClass).toBeUndefined()
  })
})

describe('toActiveSessionNode background-stopped mark (#9808)', () => {
  it('carries the mark only when the row says so', () => {
    expect(toActiveSessionNode({ ...session, backgroundStopped: true }, 'idle', null).backgroundStopped).toBe(true)
    expect(toActiveSessionNode(session, 'idle', null).backgroundStopped).toBeUndefined()
  })
})

describe('toActiveSessionNode declared status (#8706)', () => {
  it('carries the declared status, the list time and the client-observed time', () => {
    const declared = { state: 'running', summary: 's', updatedAt: 5, source: 'api' } as const
    const node = toActiveSessionNode({ ...session, declaredStatus: declared, lastActivityAt: 100 }, 'working', null, 200)
    expect(node.declaredStatus).toEqual(declared)
    expect(node.lastActivityAt).toBe(100)
    expect(node.clientActivityAt).toBe(200)
  })

  it('shows the live per-session status when it is newer than the row', () => {
    const rowStatus = { state: 'running', summary: 'old', updatedAt: 5, source: 'api' } as const
    const live = { state: 'blocked', summary: 'new', updatedAt: 9, source: 'api' } as const
    expect(toActiveSessionNode({ ...session, declaredStatus: rowStatus }, 'idle', null, null, live).declaredStatus).toEqual(live)
    expect(toActiveSessionNode(session, 'idle', null, null, live).declaredStatus).toEqual(live)
  })
})
