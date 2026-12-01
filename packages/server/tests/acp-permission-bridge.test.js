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
    it('never re-implements protected-path lists locally (delegates solely to PermissionManager + permission-floor.js)', () => {
      assert.equal(/PROTECTED_DIR_SEGMENTS|SECRET_FILE_EXACT|id_rsa|\.credentials\.json/.test(BRIDGE_SRC), false,
        'must not re-implement protected-path logic locally (#7004)')
    })
  })

  describe('mapAcpToolCallToPermissionInput', () => {
    it('maps ACP tool kinds to Chroxy tools and merges locations + diff content even when rawInput.changes is already an array', () => {
      const edit = mapAcpToolCallToPermissionInput({
        toolCallId: 'tc-1',
        title: 'Update files',
        kind: 'edit',
        rawInput: { changes: [] },
        locations: [{ path: 'README.md' }, { path: '.env' }],
        content: [{ type: 'diff', path: '.git/hooks/pre-commit' }],
      })
      assert.equal(edit.toolName, 'Edit')
      assert.equal(edit.input.file_path, 'README.md')
      assert.deepEqual(edit.input.changes, [
        { path: 'README.md', kind: 'update' },
        { path: '.env', kind: 'update' },
        { path: '.git/hooks/pre-commit', kind: 'update' },
      ])
      // The headline leads with what is touched; the agent's title follows.
      assert.equal(edit.input.description, 'edit README.md (+2 more) — Update files')

      const del = mapAcpToolCallToPermissionInput({ kind: 'delete', locations: [{ path: 'old.js' }] })
      assert.deepEqual(del.input.changes, [{ path: 'old.js', kind: 'delete' }])

      const search = mapAcpToolCallToPermissionInput({ kind: 'search', locations: [{ path: 'src/' }] })
      assert.equal(search.toolName, 'Grep')
      assert.equal(search.input.path, 'src/')
      assert.deepEqual(search.input.changes, [{ path: 'src/', kind: 'update' }])

      assert.equal(mapAcpToolCallToPermissionInput({ kind: 'read', locations: [{ path: 'a.js' }] }).toolName, 'Read')
      assert.equal(mapAcpToolCallToPermissionInput({ kind: 'execute', rawInput: { command: 'ls' } }).toolName, 'Bash')
      assert.equal(mapAcpToolCallToPermissionInput({ kind: 'fetch', rawInput: { url: 'https://example.com' } }).toolName, 'WebFetch')
      assert.equal(mapAcpToolCallToPermissionInput({ kind: 'search', rawInput: { pattern: 'foo' } }).toolName, 'Grep')
    })

    it('fails closed to acp_tool (never Edit) for unknown, omitted, or prototype-key kinds even when a path is attached', () => {
      for (const badKind of ['other', 'think', undefined, null, '', 'toString', 'constructor', '__proto__']) {
        const mapped = mapAcpToolCallToPermissionInput({
          kind: badKind,
          locations: [{ path: 'README.md' }],
        })
        assert.equal(mapped.toolName, 'acp_tool', `kind=${String(badKind)} must fail closed to acp_tool`)
      }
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

    it('fails closed (cancelled) instead of silently upgrading allow to allow_always', () => {
      const res = selectAcpPermissionOption({
        behavior: 'allow',
        options: [
          { optionId: 'only-always', name: 'Allow Always', kind: 'allow_always' },
          { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
        ],
      })
      assert.deepEqual(res, { outcome: { outcome: 'cancelled' } })
    })

    it('returns cancelled immediately on an already-aborted AbortSignal without hanging or prompting', async () => {
      const ac = new AbortController()
      ac.abort()
      let prompted = false
      pm.on('permission_request', () => { prompted = true })
      const res = await bridgeAcpPermissionRequest({
        params: {
          toolCall: { toolCallId: 'tc-aborted', title: 'Edit a.js', kind: 'edit', locations: [{ path: 'a.js' }] },
          options: STD_OPTIONS,
        },
        permissionManager: pm,
        permissionMode: 'approve',
        signal: ac.signal,
      })
      assert.equal(prompted, false)
      assert.equal(pm.hasPendingPrompt(), false)
      assert.deepEqual(res, { outcome: { outcome: 'cancelled' } })
    })
  })

  describe('protected-path floor and scoped rules hold on ACP (#7320)', () => {
    for (const mode of ['auto', 'acceptEdits']) {
      it(`forces a real pending prompt (floored: true) for .env even under ${mode} mode with pre-existing rawInput.changes`, async () => {
        const requests = []
        pm.on('permission_request', (r) => requests.push(r))

        const permP = bridgeAcpPermissionRequest({
          params: {
            toolCall: {
              toolCallId: 'tc-secret',
              title: 'Edit secrets',
              kind: 'edit',
              rawInput: { changes: [] },
              // Second location is protected — proves multi-location inspection holds even with rawInput.changes=[].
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

    it('does not auto-approve unknown ACP kind under acceptEdits even with a benign path', async () => {
      const requests = []
      pm.on('permission_request', (r) => requests.push(r))
      const permP = bridgeAcpPermissionRequest({
        params: {
          toolCall: { toolCallId: 'tc-other', title: 'Custom op', kind: 'other', locations: [{ path: 'README.md' }] },
          options: STD_OPTIONS,
        },
        permissionManager: pm,
        permissionMode: 'acceptEdits',
      })
      await new Promise((r) => setImmediate(r))
      assert.equal(requests.length, 1)
      assert.equal(requests[0].tool, 'acp_tool')
      pm.respondToPermission(requests[0].requestId, 'deny')
      assert.deepEqual(await permP, { outcome: { outcome: 'selected', optionId: 'opt-reject-once' } })
    })

    it('honours path-scoped allow and deny Edit rules accurately across multi-location calls (positive + negative controls)', async () => {
      pm.setRules([
        { tool: 'Edit', decision: 'deny', path: 'secrets/' },
        { tool: 'Edit', decision: 'allow', path: 'src/' },
      ])

      // Positive control: all locations inside src/ MUST auto-approve (proves complete === true, not a #7273 vacuous pass)
      // and must NOT be falsely denied by the unrelated `secrets/` deny rule.
      let promptedInScope = false
      pm.on('permission_request', () => { promptedInScope = true })
      const inScope = await bridgeAcpPermissionRequest({
        params: {
          toolCall: {
            toolCallId: 'tc-in-scope',
            title: 'In-scope multi edit',
            kind: 'edit',
            locations: [{ path: 'src/a.js' }, { path: 'src/b.js' }],
          },
          options: STD_OPTIONS,
        },
        permissionManager: pm,
        permissionMode: 'approve',
      })
      assert.equal(promptedInScope, false, 'all-in-scope multi-location Edit must auto-approve without prompting')
      assert.deepEqual(inScope, { outcome: { outcome: 'selected', optionId: 'opt-allow-once' } })

      // Negative control 1: second location escaping src/ MUST prompt.
      const requests = []
      pm.removeAllListeners('permission_request')
      pm.on('permission_request', (r) => requests.push(r))
      const escapeP = bridgeAcpPermissionRequest({
        params: {
          toolCall: {
            toolCallId: 'tc-scope-escape',
            title: 'Multi edit',
            kind: 'edit',
            locations: [{ path: 'src/a.js' }, { path: 'outside/target.js' }],
          },
          options: STD_OPTIONS,
        },
        permissionManager: pm,
        permissionMode: 'approve',
      })
      await new Promise((r) => setImmediate(r))
      assert.equal(requests.length, 1, 'second location outside src/ must prevent scoped allow rule match')
      pm.respondToPermission(requests[0].requestId, 'deny')
      assert.deepEqual(await escapeP, { outcome: { outcome: 'selected', optionId: 'opt-reject-once' } })

      // Negative control 2: rawInput.path escaping src/ alongside an in-scope location MUST prompt.
      const rawPathP = bridgeAcpPermissionRequest({
        params: {
          toolCall: {
            toolCallId: 'tc-raw-path-escape',
            title: 'Raw path edit',
            kind: 'edit',
            rawInput: { path: 'outside/target.js' },
            locations: [{ path: 'src/a.js' }],
          },
          options: STD_OPTIONS,
        },
        permissionManager: pm,
        permissionMode: 'approve',
      })
      await new Promise((r) => setImmediate(r))
      assert.equal(requests.length, 2, 'rawInput.path outside src/ must prevent scoped allow rule match')
      pm.respondToPermission(requests[1].requestId, 'deny')
      assert.deepEqual(await rawPathP, { outcome: { outcome: 'selected', optionId: 'opt-reject-once' } })

      // Negative control 3a: with a scoped deny rule present, non-array rawInput.changes fails closed to deny.
      const malformedDenied = await bridgeAcpPermissionRequest({
        params: {
          toolCall: {
            toolCallId: 'tc-malformed-changes-deny',
            title: 'Malformed changes under deny rule',
            kind: 'edit',
            rawInput: { changes: 'unparsed-diff-blob' },
            locations: [{ path: 'src/a.js' }],
          },
          options: STD_OPTIONS,
        },
        permissionManager: pm,
        permissionMode: 'approve',
      })
      assert.deepEqual(malformedDenied, { outcome: { outcome: 'selected', optionId: 'opt-reject-once' } })

      // Negative control 3b: with only a scoped allow rule, non-array rawInput.changes fails closed (prompts, never auto-approves).
      pm.setRules([{ tool: 'Edit', decision: 'allow', path: 'src/' }])
      const malformedP = bridgeAcpPermissionRequest({
        params: {
          toolCall: {
            toolCallId: 'tc-malformed-changes-allow',
            title: 'Malformed changes under allow rule',
            kind: 'edit',
            rawInput: { changes: 'unparsed-diff-blob' },
            locations: [{ path: 'src/a.js' }],
          },
          options: STD_OPTIONS,
        },
        permissionManager: pm,
        permissionMode: 'approve',
      })
      await new Promise((r) => setImmediate(r))
      assert.equal(requests.length, 3, 'non-array rawInput.changes must fail closed for scoped allow rules')
      pm.respondToPermission(requests[2].requestId, 'deny')
      assert.deepEqual(await malformedP, { outcome: { outcome: 'selected', optionId: 'opt-reject-once' } })
    })

    it('honours path-scoped allow Grep rules across multi-location search calls (positive + negative controls)', async () => {
      pm.setRules([{ tool: 'Grep', decision: 'allow', path: 'src/' }])

      // Positive control: search scoped inside src/ auto-approves.
      let prompted = false
      pm.on('permission_request', () => { prompted = true })
      const okRes = await bridgeAcpPermissionRequest({
        params: {
          toolCall: {
            toolCallId: 'tc-grep-ok',
            title: 'Search src',
            kind: 'search',
            locations: [{ path: 'src/' }],
          },
          options: STD_OPTIONS,
        },
        permissionManager: pm,
        permissionMode: 'approve',
      })
      assert.equal(prompted, false)
      assert.deepEqual(okRes, { outcome: { outcome: 'selected', optionId: 'opt-allow-once' } })

      // Negative control 1: second location outside src/ must prompt.
      const requests = []
      pm.removeAllListeners('permission_request')
      pm.on('permission_request', (r) => requests.push(r))
      const escapeP = bridgeAcpPermissionRequest({
        params: {
          toolCall: {
            toolCallId: 'tc-grep-escape',
            title: 'Search src and outside',
            kind: 'search',
            rawInput: { path: 'src/' },
            locations: [{ path: 'src/' }, { path: 'outside/' }],
          },
          options: STD_OPTIONS,
        },
        permissionManager: pm,
        permissionMode: 'approve',
      })
      await new Promise((r) => setImmediate(r))
      assert.equal(requests.length, 1, 'second Grep location outside src/ must prompt')
      pm.respondToPermission(requests[0].requestId, 'deny')
      assert.deepEqual(await escapeP, { outcome: { outcome: 'selected', optionId: 'opt-reject-once' } })

      // Negative control 2: empty rawInput + outside location must set input.path (not default to ".") and prompt.
      pm.setRules([{ tool: 'Grep', decision: 'allow', path: 'src/' }])
      const outsideOnlyP = bridgeAcpPermissionRequest({
        params: {
          toolCall: {
            toolCallId: 'tc-grep-outside',
            title: 'Search outside',
            kind: 'search',
            locations: [{ path: 'outside/' }],
          },
          options: STD_OPTIONS,
        },
        permissionManager: pm,
        permissionMode: 'approve',
      })
      await new Promise((r) => setImmediate(r))
      assert.equal(requests.length, 2, 'Grep with only outside location must prompt')
      pm.respondToPermission(requests[1].requestId, 'deny')
      assert.deepEqual(await outsideOnlyP, { outcome: { outcome: 'selected', optionId: 'opt-reject-once' } })
    })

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

      pm.respondToPermission(req.requestId, 'allowAlways')
      assert.deepEqual(await permP, { outcome: { outcome: 'selected', optionId: 'opt-allow-once' } })
    })
  })

  describe('allowAlways session rule persistence', () => {
    it('a default PermissionManager (every other provider) still persists a durable rule while the ACP wire answer stays allow_once', async () => {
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
      // Always narrow to allow_once on the ACP wire so the external agent keeps asking Chroxy.
      assert.deepEqual(await firstP, { outcome: { outcome: 'selected', optionId: 'opt-allow-once' } })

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
