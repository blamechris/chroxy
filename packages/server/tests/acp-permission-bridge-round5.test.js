import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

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

// Round 5: shapes below the top level of a tool call, non-object rawInput, and every bound on
// what the agent controls (selector probes, ids, kinds, strings, per-entry bytes, key counts).
describe('acp-permission-bridge round 5', () => {
  let tmpDir
  let pm

  const ask = async (toolCall, { mode = 'approve', rules = [], memory = null } = {}) => {
    pm.setRules(rules)
    const promise = bridgeAcpPermissionRequest({
      params: { toolCall, options: OPTIONS },
      permissionManager: pm,
      permissionMode: mode,
      toolCallMemory: memory,
    })
    return { res: await settledOrPending(promise), promise }
  }
  const MODES = [
    { label: 'auto', mode: 'auto', rules: [] },
    { label: 'acceptEdits', mode: 'acceptEdits', rules: [] },
    { label: 'approve with broad rules', mode: 'approve', rules: [{ tool: 'Read', decision: 'allow' }, { tool: 'Edit', decision: 'allow' }] },
  ]

  beforeEach(() => {
    tmpDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'chroxy-acp-r5-')))
    pm = new PermissionManager({ cwd: tmpDir, timeoutMs: 5000 })
  })
  afterEach(() => {
    pm.destroy()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  describe('a rawInput that is not an object is unjudgeable for path kinds', () => {
    const VALUES = ['.env', '/etc/hosts', ['.env'], 5, true, false, 0, '', '{"path":".env"}']
    for (const kind of ['read', 'edit']) {
      for (const [i, rawInput] of VALUES.entries()) {
        for (const sc of MODES) {
          it(`${kind} with rawInput ${JSON.stringify(rawInput)} prompts (${sc.label})`, async () => {
            const { res } = await ask({ toolCallId: `n${i}`, kind, locations: [{ path: 'README.md' }], rawInput }, sc)
            assert.equal(res, PENDING)
          })
        }
      }
    }

    it('also when remembered, and an absent or null rawInput is fine (control)', async () => {
      const memory = new AcpToolCallMemory()
      memory.record({ toolCallId: 'm', kind: 'read', locations: [{ path: 'README.md' }], rawInput: '.env' })
      assert.equal((await ask({ toolCallId: 'm' }, { mode: 'auto', memory })).res, PENDING)
      for (const rawInput of [undefined, null]) {
        const { res } = await ask({ toolCallId: 'c', kind: 'read', locations: [{ path: 'README.md' }], rawInput }, { mode: 'auto' })
        assert.deepEqual(res, ALLOW_ONCE)
      }
    })
  })

  describe('change entries and kind objects: only the recognised keys', () => {
    // recognised: entry { path, kind }; kind object { type, move_path }
    const CHANGES = {
      'a destination key on the entry': [{ path: 'README.md', kind: 'update', new_path: '.env' }],
      'an unknown key on the kind object': [{ path: 'README.md', kind: { type: 'update', movePath: '.env' } }],
      'a diff string on the entry': [{ path: 'README.md', kind: 'update', diff: 'rename to .env' }],
    }
    for (const [label, changes] of Object.entries(CHANGES)) {
      for (const sc of MODES) {
        it(`${label} prompts (${sc.label})`, async () => {
          const { res } = await ask({ toolCallId: 'ch', kind: 'edit', locations: [{ path: 'README.md' }], rawInput: { changes } }, sc)
          assert.equal(res, PENDING)
        })
      }
    }

    it('a remembered foreign key stays unjudgeable, and the plain shape still runs (control)', async () => {
      const memory = new AcpToolCallMemory()
      memory.record({ toolCallId: 'k', kind: 'edit', locations: [{ path: 'README.md' }], rawInput: { changes: CHANGES['a destination key on the entry'] } })
      assert.equal((await ask({ toolCallId: 'k' }, { mode: 'acceptEdits', memory })).res, PENDING)
      const ok = await ask({ toolCallId: 'k2', kind: 'edit', locations: [{ path: 'README.md' }], rawInput: { changes: [{ path: 'README.md', kind: { type: 'update' } }] } }, { mode: 'acceptEdits' })
      assert.deepEqual(ok.res, ALLOW_ONCE)
    })
  })

  describe('locations and content items: only the recognised shapes', () => {
    const README = { kind: 'edit', locations: [{ path: 'README.md' }] }
    const BAD = (dir) => ({
      'a second path-like key on a location': { kind: 'edit', locations: [{ path: 'README.md', file_path: '.env' }] },
      'a DIFF type in another case': { ...README, content: [{ type: 'DIFF', path: '.env' }] },
      'an item without a type': { ...README, content: [{ path: '.env' }] },
      'a content item with a path of its own': { ...README, content: [{ type: 'content', path: '.env', content: { type: 'text', text: 'x' } }] },
      'a resource_link naming .env': { ...README, content: [{ type: 'content', content: { type: 'resource_link', uri: pathToFileURL(join(dir, '.env')).href, name: 'x' } }] },
      'a bare resource_link item': { ...README, content: [{ type: 'resource_link', uri: pathToFileURL(join(dir, '.env')).href }] },
      'a resource block naming .env': { ...README, content: [{ type: 'content', content: { type: 'resource', resource: { uri: pathToFileURL(join(dir, '.env')).href, text: 'x' } } }] },
      'an image block with a .env uri': { ...README, content: [{ type: 'content', content: { type: 'image', data: 'AA==', mimeType: 'image/png', uri: pathToFileURL(join(dir, '.env')).href } }] },
      'a diff with an extra path-like key': { ...README, content: [{ type: 'diff', path: 'README.md', oldPath: '.env' }] },
      'a string item': { ...README, content: ['.env'] },
      'a terminal item with a path': { ...README, content: [{ type: 'terminal', terminalId: 't', path: '.env' }] },
      'a web resource_link (cannot be judged)': { ...README, content: [{ type: 'content', content: { type: 'resource_link', uri: 'https://example.com/x', name: 'x' } }] },
      'an unknown content block type': { ...README, content: [{ type: 'content', content: { type: 'mystery', path: '.env' } }] },
    })
    for (const label of Object.keys(BAD('/unused'))) {
      it(`${label} prompts under auto`, async () => {
        const { res } = await ask({ toolCallId: 'x', ...BAD(tmpDir)[label] }, { mode: 'auto' })
        assert.equal(res, PENDING)
      })
    }

    it('every recognised shape together runs (control)', async () => {
      const content = [
        { type: 'diff', path: 'README.md', oldText: 'a', newText: 'b' },
        { type: 'terminal', terminalId: 'term-1' },
        { type: 'content', content: { type: 'text', text: 'hi' } },
        { type: 'content', content: { type: 'image', data: 'AA==', mimeType: 'image/png' } },
        { type: 'content', content: { type: 'resource_link', uri: pathToFileURL(join(tmpDir, 'README.md')).href, name: 'readme' } },
        { type: 'content', content: { type: 'resource', resource: { uri: pathToFileURL(join(tmpDir, 'README.md')).href, text: 'x' } } },
      ]
      const { res } = await ask({ toolCallId: 'ok', kind: 'edit', locations: [{ path: 'README.md', line: 3 }], content }, { mode: 'auto' })
      assert.deepEqual(res, ALLOW_ONCE)
    })
  })

  describe('non-path kinds naming a path outside the cwd', () => {
    it('prompt under auto; an in-cwd path or none runs (control)', async () => {
      for (const kind of ['execute', 'fetch', 'think']) {
        const out = await ask({ toolCallId: `o-${kind}`, kind, rawInput: { command: 'ls', path: '/etc' } }, { mode: 'auto' })
        assert.equal(out.res, PENDING, kind)
        const inside = await ask({ toolCallId: `i-${kind}`, kind, rawInput: { command: 'ls', path: 'src' } }, { mode: 'auto' })
        assert.deepEqual(inside.res, ALLOW_ONCE, kind)
      }
    })
  })

  describe('selector probes are counted, not timed', () => {
    const probe = () => {
      const seen = { calls: 0 }
      return { seen, fn: () => { seen.calls++; return false } }
    }
    const search = (roots, selectors) => ({
      kind: 'search',
      locations: Array.from({ length: roots }, (_, i) => ({ path: `d${i}` })),
      rawInput: { globs: Array.from({ length: selectors }, (_, i) => `*.s${i}`) },
    })

    it('runs roots x selectors probes up to 16', () => {
      const { seen, fn } = probe()
      const mapped = mapAcpToolCallToPermissionInput(search(4, 4), { cwd: tmpDir, floorProbe: fn })
      assert.equal(seen.calls, 16)
      assert.equal(mapped.requirePrompt, false)
    })

    it('over 16 probes prompts without running any of them', () => {
      for (const [roots, selectors] of [[17, 1], [2, 9], [16, 16], [5, 4]]) {
        const { seen, fn } = probe()
        const mapped = mapAcpToolCallToPermissionInput(search(roots, selectors), { cwd: tmpDir, floorProbe: fn })
        assert.equal(seen.calls, 0, `${roots}x${selectors}`)
        assert.equal(mapped.requirePrompt, true, `${roots}x${selectors}`)
      }
    })

    it('a selector over its length limit prompts without a probe', () => {
      const { seen, fn } = probe()
      const mapped = mapAcpToolCallToPermissionInput({ kind: 'search', locations: [{ path: 'src' }], rawInput: { glob: '{a,b}'.repeat(6) + 'x'.repeat(600) } }, { cwd: tmpDir, floorProbe: fn })
      assert.equal(seen.calls, 0)
      assert.equal(mapped.requirePrompt, true)
    })
  })

  describe('what the agent controls is bounded and rejected, never sliced', () => {
    it('an over-long remembered string, title or array element stores nothing', () => {
      const memory = new AcpToolCallMemory()
      const big = 'x'.repeat(1_000_000)
      memory.record({ toolCallId: 'r', kind: 'execute', title: big, rawInput: { command: big, description: big, query: ['ok', big] } })
      const entry = memory.get('r')
      assert.equal(entry.title, null)
      assert.deepEqual(entry.rawInput, {})
      assert.equal(entry.malformed, true, 'the rejected command forces a prompt')
    })

    it('an over-long toolCallId is not remembered and a request carrying one is refused', async () => {
      const memory = new AcpToolCallMemory()
      const longId = 'i'.repeat(257)
      memory.record({ toolCallId: longId, kind: 'read', locations: [{ path: 'a.txt' }] })
      assert.equal(memory.size, 0)
      memory.record({ toolCallId: 'i'.repeat(256), kind: 'read' })
      assert.equal(memory.size, 1)
      const mapped = mapAcpToolCallToPermissionInput({ toolCallId: longId, kind: 'read', locations: [{ path: 'a.txt' }] }, { cwd: tmpDir })
      assert.equal(mapped.oversize, true)
      assert.deepEqual((await ask({ toolCallId: longId, kind: 'read', locations: [{ path: 'a.txt' }] }, { mode: 'auto' })).res, CANCELLED)
    })

    it('an over-long kind is an unknown kind: not stored, prompts, never shown', async () => {
      const memory = new AcpToolCallMemory()
      memory.record({ toolCallId: 'k', kind: 'k'.repeat(65), locations: [{ path: 'a.txt' }] })
      assert.equal(memory.get('k').kinds.size, 0)
      assert.equal(memory.get('k').malformed, true)
      const huge = 'k'.repeat(5_000_000)
      const mapped = mapAcpToolCallToPermissionInput({ toolCallId: 'k2', kind: huge, locations: [{ path: 'a.txt' }] }, { cwd: tmpDir })
      assert.equal(mapped.requirePrompt, true)
      assert.ok(mapped.input.description.length < 400, String(mapped.input.description.length))
      assert.ok(!mapped.input.description.includes('kkkk'))
      assert.notEqual(mapped.kind, huge)
      assert.equal((await ask({ toolCallId: 'k3', kind: huge, locations: [{ path: 'a.txt' }] }, { mode: 'auto' })).res, PENDING)
    })

    it('one entry may hold at most 64 KB in total: past it the entry is emptied and refused', async () => {
      const memory = new AcpToolCallMemory()
      const s = (c, n) => c.repeat(n)
      // Paths of 19 names x 200 characters (under the floor's per-name limit), each distinct.
      const longPath = (c) => (s(c, 200) + '/').repeat(19)
      memory.record({
        toolCallId: 'b',
        kind: 'read',
        locations: [{ path: 'a.txt' }],
        rawInput: {
          command: s('c', 8000), url: s('u', 8000), query: s('q', 8000), description: s('d', 8000),
          file_path: longPath('f'), path: longPath('p'), notebook_path: longPath('n'), absolute_path: longPath('a'), filePath: longPath('g'), dir_path: longPath('r'),
        },
      })
      const entry = memory.get('b')
      assert.equal(entry.oversize, true)
      assert.equal(entry.paths.size, 0)
      assert.deepEqual(entry.rawInput, {})
      assert.deepEqual((await ask({ toolCallId: 'b' }, { mode: 'auto', memory })).res, CANCELLED)
      // Under the budget it is kept.
      memory.record({ toolCallId: 'ok', kind: 'read', locations: [{ path: 'a.txt' }], rawInput: { command: s('c', 8000) } })
      assert.equal(memory.get('ok').oversize, false)
    })

    it('a rawInput with more keys than the limit is refused before anything is read or copied', () => {
      const reads = { get: 0 }
      const target = {}
      for (let i = 0; i < 5000; i++) target[`k${i}`] = 'v'
      const raw = new Proxy(target, { get(t, p, r) { reads.get++; return Reflect.get(t, p, r) } })
      const mapped = mapAcpToolCallToPermissionInput({ kind: 'read', locations: [{ path: 'a.txt' }], rawInput: raw }, { cwd: tmpDir })
      assert.equal(mapped.oversize, true)
      assert.deepEqual(mapped.input, {})
      assert.equal(reads.get, 0, 'a property was read')
      const memory = new AcpToolCallMemory()
      memory.record({ toolCallId: 'many', kind: 'read', rawInput: raw })
      assert.equal(memory.get('many').oversize, true)
      assert.equal(reads.get, 0)
    })
  })

  describe('non-path keys must hold what their name says (round 6)', () => {
    const URL_ENV = () => pathToFileURL(join(tmpDir, '.env')).href
    for (const kind of ['read', 'search']) {
      it(`a file: url naming .env prompts for a ${kind} with a benign location (auto)`, async () => {
        const { res } = await ask({ toolCallId: 'u', kind, locations: [{ path: 'README.md' }], rawInput: { url: URL_ENV() } }, { mode: 'auto' })
        assert.equal(res, PENDING)
      })
    }

    it('the file: scheme is matched in any case (auto)', async () => {
      const abs = join(tmpDir, '.env')
      for (const url of [`FILE://${abs}`, `FiLe://${abs}`]) {
        const { res } = await ask({ toolCallId: 'case', kind: 'read', locations: [{ path: 'README.md' }], rawInput: { url } }, { mode: 'auto' })
        assert.equal(res, PENDING, url)
      }
    })

    it('a file: url naming .env prompts for a fetch (auto), and a web url or a benign file: url runs (control)', async () => {
      assert.equal((await ask({ toolCallId: 'f1', kind: 'fetch', rawInput: { url: URL_ENV() } }, { mode: 'auto' })).res, PENDING)
      assert.deepEqual((await ask({ toolCallId: 'f2', kind: 'fetch', rawInput: { url: 'https://example.com/x' } }, { mode: 'auto' })).res, ALLOW_ONCE)
      assert.deepEqual((await ask({ toolCallId: 'f3', kind: 'read', locations: [{ path: 'README.md' }], rawInput: { url: 'https://example.com/x' } }, { mode: 'auto' })).res, ALLOW_ONCE)
      assert.deepEqual((await ask({ toolCallId: 'f4', kind: 'read', locations: [{ path: 'README.md' }], rawInput: { url: pathToFileURL(join(tmpDir, 'README.md')).href } }, { mode: 'auto' })).res, ALLOW_ONCE)
    })

    const FOREIGN = {
      'an object url': { url: { path: '.env' } },
      'an object command': { command: { path: '/etc/passwd' } },
      'an object content': { content: { path: '.env' } },
      'an object exclude': { exclude: { path: '/etc' } },
      'a number description': { description: 5 },
      'a list under query': { query: ['.env'] },
      'a list of non-strings under command': { command: [{ path: '.env' }] },
      'a list of non-strings under ignore': { ignore: [1, 2] },
      'an object text': { text: { a: 1 } },
      'an object old_string': { old_string: { a: 1 } },
      'an object new_string': { new_string: { a: 1 } },
      'an object description': { description: { a: 1 } },
      'an object excludes': { excludes: { a: 1 } },
      'a 65-element command list': { command: Array(65).fill('a') },
      'a 65-element exclude list': { exclude: Array(65).fill('a') },
      'an object exclude_pattern': { exclude_pattern: { a: 1 } },
    }
    for (const [label, rawInput] of Object.entries(FOREIGN)) {
      it(`${label} prompts for a path kind (auto)`, async () => {
        const { res } = await ask({ toolCallId: 'k', kind: 'read', locations: [{ path: 'README.md' }], rawInput }, { mode: 'auto' })
        assert.equal(res, PENDING)
      })
    }

    it('strings, an argv list under command, and string lists under the exclusion keys run (control)', async () => {
      const rawInput = { command: ['ls', '-la'], description: 'd', query: 'q', content: 'c', text: 't', old_string: 'o', new_string: 'n', exclude: 'a', excludes: ['b'], exclude_pattern: ['c'], ignore: 'i' }
      assert.deepEqual((await ask({ toolCallId: 'ok', kind: 'read', locations: [{ path: 'README.md' }], rawInput }, { mode: 'auto' })).res, ALLOW_ONCE)
    })

    it('lists of exactly 64 strings still run (control for the 65-element bound)', async () => {
      const rawInput = { command: Array(64).fill('a'), exclude: Array(64).fill('a') }
      assert.deepEqual((await ask({ toolCallId: 'l64', kind: 'read', locations: [{ path: 'README.md' }], rawInput }, { mode: 'auto' })).res, ALLOW_ONCE)
    })

    it('a non-path kind keeps normal policy whatever those keys hold', async () => {
      assert.deepEqual((await ask({ toolCallId: 'np', kind: 'execute', rawInput: { command: { path: 'x' } } }, { mode: 'auto' })).res, ALLOW_ONCE)
    })
  })

  describe('an over-long title is display text only (round 6)', () => {
    it('is dropped without a prompt, remembered or on the request', async () => {
      const memory = new AcpToolCallMemory()
      memory.record({ toolCallId: 'lt', kind: 'read', title: 'x'.repeat(5000), locations: [{ path: 'README.md' }] })
      assert.equal(memory.get('lt').title, null)
      assert.equal(memory.get('lt').malformed, false)
      assert.deepEqual((await ask({ toolCallId: 'lt' }, { mode: 'auto', memory })).res, ALLOW_ONCE)
      assert.deepEqual((await ask({ toolCallId: 'lt2', kind: 'read', title: 'x'.repeat(5000), locations: [{ path: 'README.md' }] }, { mode: 'auto' })).res, ALLOW_ONCE)
    })
  })

  describe('an over-long kind on a request or update for a remembered call (round 6)', () => {
    it('prompts for a request whose own kind is over-long even though the remembered kind is fine', async () => {
      const memory = new AcpToolCallMemory()
      memory.record({ toolCallId: 'rk', kind: 'read', locations: [{ path: 'README.md' }] })
      assert.deepEqual((await ask({ toolCallId: 'rk' }, { mode: 'auto', memory })).res, ALLOW_ONCE)
      assert.equal((await ask({ toolCallId: 'rk', kind: 'k'.repeat(100) }, { mode: 'auto', memory })).res, PENDING)
    })

    it('prompts after an update carrying an over-long kind', async () => {
      const memory = new AcpToolCallMemory()
      memory.record({ toolCallId: 'uk', kind: 'read', locations: [{ path: 'README.md' }] })
      memory.record({ toolCallId: 'uk', kind: 'k'.repeat(100) })
      assert.equal((await ask({ toolCallId: 'uk' }, { mode: 'auto', memory })).res, PENDING)
    })
  })

  describe('foreign keys on every content block shape (round 6)', () => {
    const README = { kind: 'edit', locations: [{ path: 'README.md' }] }
    const wrap = (content) => ({ ...README, content: [{ type: 'content', content }] })
    // In-cwd file URIs, so only the foreign key (not an outside-cwd target) can cause the prompt.
    const CASES = (dir) => ({
      'a string-valued foreign key on a text block': wrap({ type: 'text', text: 'x', uri: '.env' }),
      'an object-valued foreign key on a text block': wrap({ type: 'text', text: 'x', path: { a: '.env' } }),
      'a foreign key on an image block': wrap({ type: 'image', data: 'AA==', mimeType: 'image/png', path: '.env' }),
      'a foreign key on an audio block': wrap({ type: 'audio', data: 'AA==', mimeType: 'audio/wav', file: '.env' }),
      'a foreign key on a resource_link block': wrap({ type: 'resource_link', uri: pathToFileURL(join(dir, 'README.md')).href, name: 'x', path: '.env' }),
      'a foreign key on a resource block': wrap({ type: 'resource', resource: { uri: pathToFileURL(join(dir, 'README.md')).href, text: 'x' }, path: '.env' }),
      'a foreign key on the inner resource object': wrap({ type: 'resource', resource: { uri: pathToFileURL(join(dir, 'README.md')).href, text: 'x', path: '.env' } }),
    })
    for (const label of Object.keys(CASES('/unused'))) {
      it(`${label} prompts (auto)`, async () => {
        const { res } = await ask({ toolCallId: 'fk', ...CASES(tmpDir)[label] }, { mode: 'auto' })
        assert.equal(res, PENDING)
      })
    }
  })
})
