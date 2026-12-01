import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { PermissionManager } from '../src/permission-manager.js'

// #7320 — pins permission-manager.js `_collectTargets`: `input.changes` is unioned into the
// scoped-rule targets of every provider, so a stray `changes` field on an ordinary Edit
// can only stop a path-scoped allow rule matching, never widen it.
describe('path-scoped rules and a stray input.changes (non-ACP Edit)', () => {
  const managers = []
  const make = (rules) => {
    const pm = new PermissionManager({ cwd: process.cwd(), timeoutMs: 5000 })
    pm.setRules(rules)
    managers.push(pm)
    const requests = []
    pm.on('permission_request', (r) => requests.push(r))
    return { pm, requests }
  }
  afterEach(() => { while (managers.length) managers.pop().destroy() })

  const settledOrPending = (p) => Promise.race([p, new Promise((r) => setImmediate(() => r('pending')))])

  it('an in-scope Edit is allowed by a scoped allow rule (control)', async () => {
    const { pm } = make([{ tool: 'Edit', decision: 'allow', path: 'src/' }])
    const res = await settledOrPending(pm.handlePermission('Edit', { file_path: 'src/a.js' }, null, 'approve'))
    assert.equal(res.behavior, 'allow')
  })

  it('a stray changes target outside the scope stops the allow rule matching', async () => {
    const { pm } = make([{ tool: 'Edit', decision: 'allow', path: 'src/' }])
    const res = await settledOrPending(pm.handlePermission('Edit', { file_path: 'src/a.js', changes: [{ path: 'other/b.js', kind: 'update' }] }, null, 'approve'))
    assert.equal(res, 'pending', 'the call must prompt, not be auto-allowed')
  })

  it('an incomplete changes list means no allow rule matches', async () => {
    const { pm } = make([{ tool: 'Edit', decision: 'allow', path: 'src/' }])
    const res = await settledOrPending(pm.handlePermission('Edit', { file_path: 'src/a.js', changes: [{ nope: true }] }, null, 'approve'))
    assert.equal(res, 'pending')
  })

  it('a scoped deny rule still denies when a changes target is in scope', async () => {
    const { pm } = make([{ tool: 'Edit', decision: 'deny', path: 'secrets/' }])
    const res = await settledOrPending(pm.handlePermission('Edit', { file_path: 'src/a.js', changes: [{ path: 'secrets/k', kind: 'update' }] }, null, 'approve'))
    assert.equal(res.behavior, 'deny')
  })
})
