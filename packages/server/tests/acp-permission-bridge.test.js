import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  mapAcpToolCallToPermissionInput,
  selectAcpPermissionOption,
  bridgeAcpPermissionRequest,
} from '../src/acp-permission-bridge.js'
import { PermissionManager } from '../src/permission-manager.js'
import { PermissionRuleStore } from '../src/permission-rule-store.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const BRIDGE_SRC = readFileSync(join(__dirname, '..', 'src', 'acp-permission-bridge.js'), 'utf8')

const STD_OPTIONS = [
  { optionId: 'opt-allow-always', name: 'Allow Always', kind: 'allow_always' },
  { optionId: 'opt-allow-once', name: 'Allow Once', kind: 'allow_once' },
  { optionId: 'opt-reject-once', name: 'Reject Once', kind: 'reject_once' },
]

describe('acp-permission-bridge (#7320)', () => {
  let tmpDir
  let ruleStore
  let pm

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'chroxy-acp-perm-'))
    ruleStore = new PermissionRuleStore({ filePath: join(tmpDir, 'permission-rules.json') })
    pm = new PermissionManager({ cwd: tmpDir, ruleStore, timeoutMs: 5000 })
  })

  afterEach(() => {
    pm.destroy()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  describe('single floor invariant', () => {
    it('imports floor logic only via permission-floor.js and never re-implements protected-path lists locally', () => {
      assert.ok(/from '\.\/permission-floor\.js'/.test(BRIDGE_SRC), 'must import from permission-floor.js')
      assert.equal(/PROTECTED_DIR_SEGMENTS|SECRET_FILE_EXACT|id_rsa|\.credentials\.json/.test(BRIDGE_SRC), false,
        'must not re-implement protected-path logic locally (#7004)')
    })
  })

  describe('mapAcpToolCallToPermissionInput', () => {
    it('maps ACP tool kinds to Chroxy tools and forwards every location path into input.changes', () => {
      const edit = mapAcpToolCallToPermissionInput({
        toolCallId: 'tc-1',
        title: 'Update files',
        kind: 'edit',
        locations: [{ path: 'README.md' }, { path: '.env' }],
      })
      assert.equal(edit.toolName, 'Edit')
      assert.equal(edit.input.file_path, 'README.md')
      assert.deepEqual(edit.input.changes, [{ path: 'README.md' }, { path: '.env' }])
      assert.equal(edit.input.description, 'Update files')

      assert.equal(mapAcpToolCallToPermissionInput({ kind: 'read', locations: [{ path: 'a.js' }] }).toolName, 'Read')
      assert.equal(mapAcpToolCallToPermissionInput({ kind: 'execute', rawInput: { command: 'ls' } }).toolName, 'Bash')
      assert.equal(mapAcpToolCallToPermissionInput({ kind: 'fetch', rawInput: { url: 'https://example.com' } }).toolName, 'WebFetch')
      assert.equal(mapAcpToolCallToPermissionInput({ kind: 'search', rawInput: { pattern: 'foo' } }).toolName, 'Grep')
    })
  })

  describe('allow and deny through real PermissionManager', () => {
    it('resolves user allow to allow_once and user deny to reject_once', async () => {
      const pendingAllow = new Promise((resolve) => pm.once('permission_request', resolve))
      const allowP = bridgeAcpPermissionRequest({
        params: {
          toolCall: { toolCallId: 'tc-allow', title: 'Edit src/app.js', kind: 'edit', locations: [{ path: 'src/app.js' }] },
          options: STD_OPTIONS,
        },
        permissionManager: pm,
        permissionMode: 'approve',
      })
      const req1 = await pendingAllow
      assert.equal(req1.tool, 'Edit')
      assert.equal(req1.floored, false)
      pm.respondToPermission(req1.requestId, 'allow')
      assert.deepEqual(await allowP, { outcome: { outcome: 'selected', optionId: 'opt-allow-once' } })

      const pendingDeny = new Promise((resolve) => pm.once('permission_request', resolve))
      const denyP = bridgeAcpPermissionRequest({
        params: {
          toolCall: { toolCallId: 'tc-deny', title: 'Run shell', kind: 'execute', rawInput: { command: 'rm -rf tmp' } },
          options: STD_OPTIONS,
        },
        permissionManager: pm,
        permissionMode: 'approve',
      })
      const req2 = await pendingDeny
      assert.equal(req2.tool, 'Bash')
      pm.respondToPermission(req2.requestId, 'deny')
      assert.deepEqual(await denyP, { outcome: { outcome: 'selected', optionId: 'opt-reject-once' } })
    })

    it('fails closed (cancelled) instead of silently upgrading one-shot allow to allow_always', () => {
      const res = selectAcpPermissionOption({
        behavior: 'allow',
        allowAlways: false,
        toolName: 'Edit',
        input: { file_path: 'README.md' },
        cwd: tmpDir,
        options: [
          { optionId: 'only-always', name: 'Allow Always', kind: 'allow_always' },
          { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
        ],
      })
      assert.deepEqual(res, { outcome: { outcome: 'cancelled' } })
    })
  })

  describe('protected-path floor holds on ACP (#7320)', () => {
    for (const mode of ['auto', 'acceptEdits']) {
      it(`forces a real pending prompt (floored: true) for .env even under ${mode} mode`, async () => {
        const requests = []
        pm.on('permission_request', (r) => requests.push(r))

        const permP = bridgeAcpPermissionRequest({
          params: {
            toolCall: {
              toolCallId: 'tc-secret',
              title: 'Edit secrets',
              kind: 'edit',
              // Second location is protected — proves multi-location inspection holds.
              locations: [{ path: 'README.md' }, { path: '.env' }],
            },
            options: STD_OPTIONS,
          },
          permissionManager: pm,
          permissionMode: mode,
        })

        // Give microtasks a chance to settle; must NOT silently auto-approve.
        await new Promise((r) => setImmediate(r))
        assert.equal(requests.length, 1, `protected target must prompt under ${mode} mode`)
        assert.equal(requests[0].floored, true)

        // User deny blocks execution.
        pm.respondToPermission(requests[0].requestId, 'deny')
        assert.deepEqual(await permP, { outcome: { outcome: 'selected', optionId: 'opt-reject-once' } })
      })
    }

    it('forces a real pending prompt for .env even with a broad allow Edit session rule, and never promotes to allow_always', async () => {
      pm.setRules([{ tool: 'Edit', decision: 'allow' }])
      const reqP = new Promise((resolve) => pm.once('permission_request', resolve))

      const permP = bridgeAcpPermissionRequest({
        params: {
          toolCall: { toolCallId: 'tc-env-rule', title: 'Write .env', kind: 'edit', locations: [{ path: '.env' }] },
          options: STD_OPTIONS,
        },
        permissionManager: pm,
        permissionMode: 'approve',
      })

      const req = await reqP
      assert.equal(req.floored, true)

      // Even if user clicks allowAlways on a floored target, ACP option narrows to allow_once.
      pm.respondToPermission(req.requestId, 'allowAlways')
      assert.deepEqual(await permP, { outcome: { outcome: 'selected', optionId: 'opt-allow-once' } })
    })
  })

  describe('allowAlways session rule persistence', () => {
    it('persists a durable rule for Edit via PermissionRuleStore and auto-approves the next benign Edit', async () => {
      const req1P = new Promise((resolve) => pm.once('permission_request', resolve))
      const firstP = bridgeAcpPermissionRequest({
        params: {
          toolCall: { toolCallId: 'tc-edit-1', title: 'Edit a.js', kind: 'edit', locations: [{ path: 'a.js' }] },
          options: STD_OPTIONS,
        },
        permissionManager: pm,
        permissionMode: 'approve',
      })
      const req1 = await req1P
      pm.respondToPermission(req1.requestId, 'allowAlways')
      assert.deepEqual(await firstP, { outcome: { outcome: 'selected', optionId: 'opt-allow-always' } })

      // Verify persisted in ruleStore and honoured automatically on the next benign Edit.
      assert.ok(ruleStore.getRules(tmpDir).some((r) => r.tool === 'Edit' && r.decision === 'allow'))

      let promptedSecond = false
      pm.on('permission_request', () => { promptedSecond = true })
      const second = await bridgeAcpPermissionRequest({
        params: {
          toolCall: { toolCallId: 'tc-edit-2', title: 'Edit b.js', kind: 'edit', locations: [{ path: 'b.js' }] },
          options: STD_OPTIONS,
        },
        permissionManager: pm,
        permissionMode: 'approve',
      })
      assert.equal(promptedSecond, false)
      assert.deepEqual(second, { outcome: { outcome: 'selected', optionId: 'opt-allow-once' } })
    })

    it('never grants allow_always or persists a rule for execute (Bash / NEVER_AUTO_ALLOW)', async () => {
      const reqP = new Promise((resolve) => pm.once('permission_request', resolve))
      const resP = bridgeAcpPermissionRequest({
        params: {
          toolCall: { toolCallId: 'tc-bash', title: 'Run npm test', kind: 'execute', rawInput: { command: 'npm test' } },
          options: STD_OPTIONS,
        },
        permissionManager: pm,
        permissionMode: 'approve',
      })
      const req = await reqP
      pm.respondToPermission(req.requestId, 'allowAlways')
      // Narrowed to allow_once; never standing allow_always for shell execution.
      assert.deepEqual(await resP, { outcome: { outcome: 'selected', optionId: 'opt-allow-once' } })
      assert.equal(ruleStore.getRules(tmpDir).some((r) => r.tool === 'Bash'), false)
    })
  })
})
