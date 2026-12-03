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
