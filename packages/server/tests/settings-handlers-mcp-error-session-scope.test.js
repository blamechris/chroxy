import { describe, it, mock } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { settingsHandlers } from '../src/handlers/settings-handlers.js'
import { nsCtx } from './test-helpers.js'

// The dashboard timeout tests consume these exact envelopes too. Comparing the
// complete serialized server response here prevents a client-only wire fixture.
const envelopes = JSON.parse(readFileSync(new URL('./fixtures/mcp-error-envelopes.json', import.meta.url), 'utf8'))
const operations = [
  { op: 'add', type: 'add_mcp_server', method: 'addMcpServer', payload: { name: 'filesystem', config: { command: 'npx' }, scope: 'project' }, result: { ok: false } },
  { op: 'remove', type: 'remove_mcp_server', method: 'removeMcpServer', payload: { name: 'filesystem', scope: 'project' }, result: { ok: true, found: false } },
  { type: 'set_mcp_server_enabled', method: 'setMcpServerEnabled', payload: { server: 'filesystem', enabled: false }, result: { found: false } },
  { type: 'submit_mcp_auth_code', method: 'submitMcpAuthCode', payload: { server: 'filesystem', code: 'test-code' }, result: { found: false } },
]
const ws = { readyState: 1 }

function setup(session) {
  const frames = []
  const ctx = nsCtx({
    sessionManager: { getSession: mock.fn(() => ({ session })) },
    send: mock.fn((_ws, frame) => frames.push(JSON.parse(JSON.stringify(frame)))),
  })
  return { ctx, frames }
}

describe('MCP server-management error session ownership (#10248)', () => {
  for (const { op, type, method, payload, result } of operations) {
    for (const explicitTarget of [true, false]) {
      it(`${type}: retains the ${explicitTarget ? 'explicit' : 'active'} target after the client switches sessions`, async () => {
        let finish
        const session = { [method]: mock.fn(() => new Promise((resolve) => { finish = resolve })) }
        const { ctx, frames } = setup(session)
        const client = { id: 'client', isPrimaryToken: true, activeSessionId: explicitTarget ? 'session-b' : 'session-a' }
        const pending = settingsHandlers[type](ws, client, {
          ...payload, requestId: 'mcp-request',
          ...(explicitTarget ? { sessionId: 'session-a' } : {}),
        }, ctx)
        assert.equal(session[method].mock.callCount(), 1)
        assert.equal(ctx.sessions.sessionManager.getSession.mock.calls[0].arguments[0], 'session-a')
        client.activeSessionId = 'session-b'
        finish(result)
        await pending

        assert.equal(frames.length, 1)
        assert.equal(frames[0].sessionId, 'session-a', 'the wire envelope must retain the request target')
        if (op) assert.deepEqual(frames[0], envelopes[op])
      })
    }

    for (const failure of ['unsupported', 'throw', 'rejected']) {
      it(`${type}: scopes ${failure} errors to the target`, async () => {
        const session = failure === 'unsupported' ? {} : {
          [method]: mock.fn(async () => {
            if (failure === 'throw') throw new Error('operation failed')
            return { ok: false, found: false, error: 'operation failed' }
          }),
        }
        const { ctx, frames } = setup(session)
        await settingsHandlers[type](ws, { id: 'client', isPrimaryToken: true, activeSessionId: 'session-b' }, {
          ...payload, requestId: 'mcp-request', sessionId: 'session-a',
        }, ctx)
        assert.equal(frames.length, 1)
        assert.equal(frames[0].sessionId, 'session-a')
      })
    }

    it(`${type}: validation errors retain the request target`, async () => {
      const { ctx, frames } = setup({})
      await settingsHandlers[type](ws, { id: 'client', isPrimaryToken: true, activeSessionId: 'session-b' }, {
        requestId: 'mcp-request', sessionId: 'session-a',
      }, ctx)
      assert.equal(frames.length, 1)
      assert.equal(frames[0].sessionId, 'session-a')
    })

    for (const legacyEntry of [true, false]) {
      it(`${type}: keeps ${legacyEntry ? 'legacy session' : 'missing session'} errors genuinely sessionless`, async () => {
        const { ctx, frames } = setup({ [method]: async () => result })
        if (!legacyEntry) ctx.sessions.sessionManager.getSession = () => null
        await settingsHandlers[type](ws, { id: 'client', isPrimaryToken: true }, {
          ...payload, requestId: 'mcp-request',
        }, ctx)
        assert.equal(frames.length, 1)
        assert.equal(Object.hasOwn(frames[0], 'sessionId'), false)
      })
    }
  }
})
