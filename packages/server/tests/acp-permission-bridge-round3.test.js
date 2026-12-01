import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  mapAcpToolCallToPermissionInput,
  bridgeAcpPermissionRequest,
  AcpToolCallMemory,
} from '../src/acp-permission-bridge.js'
import { PermissionManager } from '../src/permission-manager.js'

const OPTIONS = [
  { optionId: 'opt-allow-once', name: 'Allow Once', kind: 'allow_once' },
  { optionId: 'opt-reject-once', name: 'Reject Once', kind: 'reject_once' },
]
const ALLOW_ONCE = { outcome: { outcome: 'selected', optionId: 'opt-allow-once' } }
const CANCELLED = { outcome: { outcome: 'cancelled' } }
const PENDING = Symbol('pending')
const settledOrPending = (promise) => Promise.race([promise, new Promise((r) => setImmediate(() => r(PENDING)))])

// Round 3 of the review of the ACP permission bridge: selectors and path keys for every
// path kind, the Glob-tool spellings, delete/move inside an edit, the floor's caps applied
// before any path is resolved, and bounded per-id memory.
describe('acp-permission-bridge round 3', () => {
  let tmpDir
  let pm
  let requests

  const ask = async (toolCall, { mode = 'approve', rules = null, memory = null } = {}) => {
    pm.setRules(rules || [])
    const promise = bridgeAcpPermissionRequest({
      params: { toolCall, options: OPTIONS },
      permissionManager: pm,
      permissionMode: mode,
      toolCallMemory: memory,
    })
    return { res: await settledOrPending(promise), promise }
  }

  beforeEach(() => {
    tmpDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'chroxy-acp-r3-')))
    requests = []
    pm = new PermissionManager({ cwd: tmpDir, timeoutMs: 5000 })
    pm.on('permission_request', (r) => requests.push(r))
  })
  afterEach(() => {
    pm.destroy()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  // Each scenario: the mode and the allow rule (if any) that, without the fix, answered silently.
  const SCENARIOS = [
    { label: 'acceptEdits, no rule', mode: 'acceptEdits', rules: [], tool: 'Read' },
    { label: 'auto, no rule', mode: 'auto', rules: [], tool: 'Read' },
    { label: 'approve with a Read allow rule', mode: 'approve', rules: [{ tool: 'Read', decision: 'allow' }], tool: 'Read' },
  ]

  describe('selectors are judged for every path kind', () => {
    const SELECTORS = ['**/.env*', '**/*.pem', 'id_rsa*', '*.{js,env}']
    for (const sc of SCENARIOS) {
      for (const include of SELECTORS) {
        it(`a read of the cwd with include ${JSON.stringify(include)} prompts (${sc.label})`, async () => {
          const { res } = await ask({ toolCallId: 'r', kind: 'read', locations: [{ path: '.' }], rawInput: { include } }, sc)
          assert.equal(res, PENDING)
        })
      }
    }

    it('an array selector is judged element by element, whichever alias carries it', async () => {
      for (const rawInput of [{ glob: ['.env*', 'x'] }, { include: ['x', '.env*'] }, { globs: ['.env*'] }]) {
        const { res } = await ask({ toolCallId: 'a', kind: 'read', locations: [{ path: '.' }], rawInput }, { mode: 'auto' })
        assert.equal(res, PENDING, JSON.stringify(rawInput))
      }
    })

    it('a benign selector over a directory still runs (control)', async () => {
      const { res } = await ask({ toolCallId: 'c', kind: 'read', locations: [{ path: '.' }], rawInput: { include: '*.js' } }, { mode: 'auto' })
      assert.deepEqual(res, ALLOW_ONCE)
    })
  })

  describe('path-list and further path keys are targets', () => {
    for (const rawInput of [
      { paths: ['.env'] }, { files: ['.env'] }, { file_paths: ['.env'] },
      { file: '.env' }, { uri: '.env' }, { source: '.env' }, { destination: '.env' }, { target: '.env' },
    ]) {
      it(`a read of a.txt beside ${JSON.stringify(rawInput)} prompts under auto, and is floored`, async () => {
        const { res } = await ask({ toolCallId: 'p', kind: 'read', locations: [{ path: 'a.txt' }], rawInput }, { mode: 'auto' })
        assert.equal(res, PENDING)
        assert.equal(requests.at(-1).floored, true)
      })
    }

    it('benign values in those keys run, and are read as targets (control)', async () => {
      const { res } = await ask({ toolCallId: 'p2', kind: 'read', locations: [{ path: 'a.txt' }], rawInput: { paths: ['b.txt'], file: 'c.txt' } }, { mode: 'auto' })
      assert.deepEqual(res, ALLOW_ONCE)
      const mapped = mapAcpToolCallToPermissionInput({ kind: 'read', locations: [{ path: 'a.txt' }], rawInput: { paths: ['b.txt'] } }, { cwd: tmpDir })
      assert.deepEqual(mapped.input.changes.map((c) => c.path), ['a.txt', 'b.txt'])
    })
  })

  describe('unrecognised rawInput keys are unjudgeable for path kinds', () => {
    it('prompts for a string, array or object under a key the mapper does not know', async () => {
      for (const rawInput of [{ mode: 'x' }, { extra: ['.env'] }, { options: { a: 1 } }]) {
        const { res } = await ask({ toolCallId: 'u', kind: 'read', locations: [{ path: 'a.txt' }], rawInput }, { mode: 'auto' })
        assert.equal(res, PENDING, JSON.stringify(rawInput))
      }
    })

    it('numbers, booleans and null under unknown keys do not matter, and non-path kinds keep normal policy', async () => {
      const ok = await ask({ toolCallId: 'u2', kind: 'read', locations: [{ path: 'a.txt' }], rawInput: { limit: 10, caseSensitive: true, other: null } }, { mode: 'auto' })
      assert.deepEqual(ok.res, ALLOW_ONCE)
      const exec = await ask({ toolCallId: 'u3', kind: 'execute', rawInput: { command: 'ls', mode: 'x' } }, { mode: 'auto' })
      assert.deepEqual(exec.res, ALLOW_ONCE)
    })

    it('every recognised key is accepted', () => {
      const raw = {
        file_path: 'a', path: 'a', notebook_path: 'a', absolute_path: 'a', filePath: 'a', dir_path: 'a',
        file: 'a', filename: 'a', uri: 'a', source: 'a', destination: 'a', src: 'a', dst: 'a', target: 'a',
        old_path: 'a', new_path: 'a', from_path: 'a', to_path: 'a',
        paths: ['a'], files: ['a'], file_paths: ['a'], filePaths: ['a'], sources: ['a'], destinations: ['a'],
        glob: '*.js', globs: ['*.js'], include: '*.js', includes: ['*.js'], pattern: '*.js', patterns: ['*.js'], file_pattern: '*.js', include_pattern: '*.js',
        command: 'x', description: 'x', query: 'x', url: 'x', content: 'x', text: 'x', old_string: 'x', new_string: 'x',
        exclude: 'x', excludes: ['x'], exclude_pattern: 'x', ignore: 'x',
      }
      const mapped = mapAcpToolCallToPermissionInput({ kind: 'read', locations: [{ path: 'a' }], rawInput: raw }, { cwd: tmpDir })
      assert.equal(mapped.requirePrompt, false)
    })

    it('a remembered unrecognised key stays unjudgeable for the later request', async () => {
      const memory = new AcpToolCallMemory()
      memory.record({ toolCallId: 'm', kind: 'read', locations: [{ path: 'a.txt' }], rawInput: { weird: '.env' } })
      const { res } = await ask({ toolCallId: 'm' }, { mode: 'auto', memory })
      assert.equal(res, PENDING)
    })
  })

  describe('the Glob-tool and other selector spellings', () => {
    const CASES = [
      { locations: [{ path: '.' }], rawInput: { pattern: '**/*.pem' } },
      { rawInput: { pattern: 'id_rsa*', dir_path: '.' } },
      { locations: [{ path: '.' }], rawInput: { globs: ['.env*'] } },
      { locations: [{ path: '.' }], rawInput: { file_pattern: '.env*' } },
      { locations: [{ path: '.' }], rawInput: { include_pattern: '.env*' } },
    ]
    for (const [i, c] of CASES.entries()) {
      for (const sc of [
        { label: 'auto', mode: 'auto', rules: [] },
        { label: 'acceptEdits', mode: 'acceptEdits', rules: [] },
        { label: 'approve with a Grep allow rule', mode: 'approve', rules: [{ tool: 'Grep', decision: 'allow' }] },
      ]) {
        it(`case ${i} ${JSON.stringify(c.rawInput)} prompts (${sc.label})`, async () => {
          const { res } = await ask({ toolCallId: `g${i}`, kind: 'search', ...c }, sc)
          assert.equal(res, PENDING)
        })
      }
    }

    it('a plain pattern over a benign root still runs (control)', async () => {
      const { res } = await ask({ toolCallId: 'gc', kind: 'search', locations: [{ path: 'src' }], rawInput: { pattern: 'TODO' } }, { mode: 'auto' })
      assert.deepEqual(res, ALLOW_ONCE)
    })
  })

  describe('delete and move inside an edit', () => {
    const CHANGES = {
      'a delete entry': [{ path: 'b.txt', kind: 'delete' }],
      'a delete entry (object kind)': [{ path: 'b.txt', kind: { type: 'delete' } }],
      'an in-cwd rename': [{ path: 'b.txt', kind: { type: 'update', move_path: 'c.txt' } }],
    }
    for (const [label, changes] of Object.entries(CHANGES)) {
      for (const sc of [
        { label: 'acceptEdits', mode: 'acceptEdits', rules: [] },
        { label: 'auto', mode: 'auto', rules: [] },
        { label: 'approve with an Edit allow rule', mode: 'approve', rules: [{ tool: 'Edit', decision: 'allow' }] },
      ]) {
        it(`${label} prompts (${sc.label})`, async () => {
          const { res } = await ask({ toolCallId: 'd', kind: 'edit', rawInput: { changes } }, sc)
          assert.equal(res, PENDING)
        })
      }
    }

    it('a plain update entry still runs under acceptEdits (control), and a remembered delete sticks', async () => {
      const ok = await ask({ toolCallId: 'd2', kind: 'edit', rawInput: { changes: [{ path: 'b.txt', kind: 'update' }] } }, { mode: 'acceptEdits' })
      assert.deepEqual(ok.res, ALLOW_ONCE)
      const memory = new AcpToolCallMemory()
      memory.record({ toolCallId: 'd3', kind: 'edit', rawInput: { changes: [{ path: 'b.txt', kind: 'delete' }] } })
      assert.equal((await ask({ toolCallId: 'd3' }, { mode: 'acceptEdits', memory })).res, PENDING)
    })
  })

  describe("the floor's caps apply before any path is resolved", () => {
    const spy = () => {
      const seen = { calls: 0, budgets: new Set() }
      const fn = (realBase, target, budget) => { seen.calls++; seen.budgets.add(budget); return join(realBase, target) }
      return { seen, fn }
    }

    it('refuses the measured deep-path shape without resolving a single path', () => {
      const { seen, fn } = spy()
      const locations = Array.from({ length: 45 }, (_, i) => ({ path: 'a/..'.repeat(500) + '/f' + i }))
      const mapped = mapAcpToolCallToPermissionInput({ kind: 'edit', locations }, { cwd: tmpDir, resolveTarget: fn })
      assert.equal(mapped.oversize, true)
      assert.equal(seen.calls, 0)
    })

    it('refuses a path over the per-target byte, component or name limits, and a call over the byte limit', () => {
      const { seen, fn } = spy()
      const huge = 'x'.repeat(50_000_000)
      const cases = {
        'a 50 MB path': [huge],
        'a path over the byte limit': ['a'.repeat(4097)],
        'a path over the component limit': ['a/'.repeat(300) + 'z'],
        'a name over the name limit': ['x'.repeat(256)],
        'a call over the byte limit': Array.from({ length: 70 }, (_, i) => ('x'.repeat(200) + '/').repeat(19) + i),
      }
      for (const [label, paths] of Object.entries(cases)) {
        const mapped = mapAcpToolCallToPermissionInput({ kind: 'edit', locations: paths.map((path) => ({ path })) }, { cwd: tmpDir, resolveTarget: fn })
        assert.equal(mapped.oversize, true, label)
      }
      assert.equal(seen.calls, 0, 'nothing was resolved')
    })

    it('shares ONE walk budget across every path of a call, and resolves each path once', () => {
      const { seen, fn } = spy()
      const locations = Array.from({ length: 30 }, (_, i) => ({ path: `d${i}/f${i}.txt` }))
      const mapped = mapAcpToolCallToPermissionInput({ kind: 'edit', locations }, { cwd: tmpDir, resolveTarget: fn })
      assert.equal(mapped.oversize, false)
      assert.equal(seen.calls, 30)
      assert.equal(seen.budgets.size, 1, 'the paths of one call must share exactly one walk budget object')
      assert.ok([...seen.budgets][0].left <= 16384)
    })

    it('a request over the caps is cancelled, not prompted', async () => {
      const { res } = await ask({ toolCallId: 'cap', kind: 'edit', locations: [{ path: 'x'.repeat(5000) }] }, { mode: 'auto' })
      assert.deepEqual(res, CANCELLED)
      assert.equal(requests.length, 0)
    })
  })

  describe('per-id memory is bounded', () => {
    it('keeps at most 8 kinds per id, then stays "kind changed" (always prompts) without storing more', async () => {
      const memory = new AcpToolCallMemory()
      for (let i = 0; i < 20; i++) memory.record({ toolCallId: 'k', kind: `kind-${i}` })
      const entry = memory.get('k')
      assert.equal(entry.kinds.size, 8)
      assert.equal(entry.kindsOverflow, true)
      const { res } = await ask({ toolCallId: 'k', kind: 'think' }, { mode: 'auto', memory })
      assert.equal(res, PENDING)
    })

    it('updates mutate the entry in place instead of copying it', () => {
      const memory = new AcpToolCallMemory()
      memory.record({ toolCallId: 'k', kind: 'read', locations: [{ path: 'a' }] })
      const entry = memory.get('k')
      const { kinds, paths, selectors } = entry
      for (let i = 0; i < 2000; i++) memory.record({ toolCallId: 'k', kind: i % 2 ? 'read' : 'edit' })
      assert.equal(memory.get('k'), entry)
      assert.equal(entry.kinds, kinds)
      assert.equal(entry.paths, paths)
      assert.equal(entry.selectors, selectors)
    })

    it('an entry that went oversize stops accumulating', () => {
      const memory = new AcpToolCallMemory()
      memory.record({ toolCallId: 'o', kind: 'edit', locations: Array.from({ length: 1025 }, (_, i) => ({ path: `f${i}` })) })
      const entry = memory.get('o')
      assert.equal(entry.oversize, true)
      assert.equal(entry.paths.size, 0)
      memory.record({ toolCallId: 'o', kind: 'think', locations: [{ path: 'later' }] })
      assert.equal(entry.paths.size, 0)
      assert.equal(entry.kinds.has('think'), false, 'a refused call keeps recording kinds')
    })

    it('marks an over-limit path or string at record time and bounds what is kept', async () => {
      const memory = new AcpToolCallMemory()
      memory.record({ toolCallId: 'p', kind: 'edit', locations: [{ path: 'x'.repeat(5000) }] })
      assert.equal(memory.get('p').oversize, true)
      assert.deepEqual((await ask({ toolCallId: 'p' }, { mode: 'auto', memory })).res, CANCELLED)

      memory.record({ toolCallId: 'c', kind: 'execute', rawInput: { command: 'echo '.concat('y'.repeat(100_000)) } })
      const entry = memory.get('c')
      assert.equal(entry.rawInput.command, undefined, 'an over-long value is rejected, not sliced')
      assert.equal(entry.malformed, true, 'a rejected value forces a prompt')
      assert.equal((await ask({ toolCallId: 'c' }, { mode: 'auto', memory })).res, PENDING)

      // A title is display text: an over-long one is dropped, not stored, and causes no prompt.
      memory.record({ toolCallId: 't', kind: 'read', title: 'T'.repeat(50_000), locations: [{ path: 'a.txt' }] })
      assert.equal(memory.get('t').title, null, 'an over-long title is dropped, not sliced')
      assert.equal(memory.get('t').malformed, false, 'a long title must not cause a prompt')
      assert.deepEqual((await ask({ toolCallId: 't' }, { mode: 'auto', memory })).res, ALLOW_ONCE)
    })

    it('clips the command in the prompt description', () => {
      const mapped = mapAcpToolCallToPermissionInput({ kind: 'execute', title: 'Run', rawInput: { command: 'z'.repeat(5_000_000) } }, { cwd: tmpDir })
      assert.ok(mapped.input.description.length < 400, String(mapped.input.description.length))
      assert.ok(mapped.input.description.startsWith('zzz'))
    })
  })
})
