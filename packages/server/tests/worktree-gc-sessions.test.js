import assert from 'node:assert/strict'
import { join } from 'node:path'
import { after, beforeEach, it, mock } from 'node:test'
import { Command } from 'commander'

// Keep the real CLI action, but never import the Git adapter or discover repos.
const calls = []
const unexpected = (name) => () => { calls.push(name); throw new Error(name) }
const root = 'synthetic'
const base = join(root, 'worktrees')
const exportKey = Number(process.versions.node.split('.')[0]) >= 26 ? 'exports' : 'namedExports'
const mocks = [
  mock.module('../src/cli/shared.js', { [exportKey]: { configDir: () => root, configFile: unexpected('config') } }),
  mock.module('../src/control-room/repo-set.js', { [exportKey]: { resolveRepoSet: unexpected('discover') } }),
  mock.module('../src/worktree-gc.js', { [exportKey]: {
    planRepoGc: unexpected('plan'), applyPlan: unexpected('apply'),
  } }),
]
const { registerWorktreeCommand, runWorktreeGc } = await import('../src/cli/worktree-gc-cmd.js')
beforeEach(() => { calls.length = 0 })
after(() => { for (const m of mocks) m.restore() })

const a = 'a'.repeat(32)
const b = 'b'.repeat(32)
const c = 'c'.repeat(32)
const d = 'd'.repeat(32)

function fixture(entries, baseType = 'dir', rootType = 'dir') {
  const names = Object.keys(entries)
  const types = new Map([[root, rootType], [base, baseType], ...names.map(n => [join(base, n), entries[n]])])
  const output = []
  const metadata = []
  let reads = 0
  let closed = false
  const deps = {
    write: line => output.push(line),
    read: unexpected('read'), exists: unexpected('exists'), exec: unexpected('du'),
    planDeps: { git: unexpected('git') },
    lstat(path) {
      metadata.push(path)
      const type = types.get(path)
      if (!type || type === 'denied') throw Object.assign(new Error('private path'), { code: type ? 'EACCES' : 'ENOENT' })
      return { isDirectory: () => type === 'dir', isFile: () => type === 'file' }
    },
    opendir(path) {
      if (path !== base) return unexpected('descend')()
      return {
        readSync() { return reads < names.length ? { name: names[reads++] } : null },
        closeSync() { closed = true },
      }
    },
  }
  const cli = new Command().exitOverride().configureOutput({ writeErr() {} })
  registerWorktreeCommand(cli, deps)
  const run = (...args) => cli.parseAsync(['worktree', 'gc', ...args], { from: 'user' })
  return { deps, output, metadata, run, get reads() { return reads }, get closed() { return closed } }
}

it('lists marker evidence separately from unknown retention without inspecting any checkout', async () => {
  const f = fixture({ [a]: 'dir', [`.keep-${a}`]: 'file', [b]: 'dir', [`.keep-${c}`]: 'file', [d]: 'dir', [`.keep-${d}`]: 'denied', other: 'dir' })
  await f.run('--sessions', '--json')
  const report = JSON.parse(f.output[0])
  assert.equal(report.applied, null)
  assert.equal(report.reclaimableCount, undefined)
  assert.equal(report.repository, 'unknown')
  assert.equal(report.sessionState, 'unknown')
  assert.equal(report.writers, 'unknown')
  assert.equal(report.sizeKib, null)
  assert.equal(report.listing, 'complete')
  assert.deepEqual(report.sessions, [
    { path: `worktrees/${a}`, folder: 'present', marker: 'present' },
    { path: `worktrees/${b}`, folder: 'present', marker: 'absent' },
    { path: `worktrees/${c}`, folder: 'absent', marker: 'present' },
    { path: `worktrees/${d}`, folder: 'present', marker: 'unknown' },
  ])
  assert.deepEqual(f.metadata, [root, base, ...[a, b, c, d].flatMap(id => [join(base, id), join(base, `.keep-${id}`)])])
  assert.equal(f.closed, true)
  assert.deepEqual(calls, [])
})

it('reports relative paths and unknowns in human output without following link-shaped entries', async () => {
  const f = fixture({ [a]: 'dir', [`.keep-${a}`]: 'file', [b]: 'link', [`.keep-${b}`]: 'link' })
  await f.run('--sessions')
  const [text] = f.output
  assert.ok(text.includes(`worktrees/${a}  folder present, marker present`))
  assert.ok(text.includes(`worktrees/${b}  folder unknown, marker unknown`))
  assert.match(text, /size.*unknown/i)
  assert.doesNotMatch(text, /reclaim|--apply|synthetic|private path/i)
  assert.deepEqual(calls, [])
})

it('does not open a linked or unreadable worktree base', async () => {
  for (const [baseType, rootType] of [['link', 'dir'], ['denied', 'dir'], ['dir', 'link']]) {
    const f = fixture({ [a]: 'dir' }, baseType, rootType)
    await f.run('--sessions', '--json')
    assert.equal(JSON.parse(f.output[0]).listing, 'unknown')
    assert.deepEqual(f.metadata, rootType === 'link' ? [root] : [root, base])
    assert.equal(f.reads, 0)
  }
  assert.deepEqual(calls, [])
})

it('bounds the directory scan including unrelated names and labels partial output', async () => {
  const f = fixture(Object.fromEntries(Array.from({ length: 1100 }, (_, i) => [`other-${i}`, 'file'])))
  await f.run('--sessions', '--json')
  assert.equal(JSON.parse(f.output[0]).listing, 'partial')
  assert.ok(f.reads <= 1001)
  assert.equal(f.closed, true)
  assert.deepEqual(f.metadata, [root, base])
  assert.deepEqual(calls, [])
})

it('keeps partial evidence on a read error without printing the underlying path', async () => {
  const f = fixture({ [a]: 'dir' })
  let first = true
  f.deps.opendir = () => ({
    readSync() {
      if (!first) throw new Error('private path')
      first = false
      return { name: a }
    },
    closeSync() {},
  })
  await f.run('--sessions', '--json')
  const report = JSON.parse(f.output[0])
  assert.equal(report.listing, 'partial')
  assert.equal(report.sessions[0].path, `worktrees/${a}`)
  assert.doesNotMatch(f.output[0], /private path/)
  assert.deepEqual(calls, [])
})

it('leaves the ordinary repo dry run unchanged and never opens the session directory', async () => {
  const f = fixture({ [a]: 'dir' })
  f.deps.configPath = 'synthetic-config'
  f.deps.exists = () => false
  f.deps.plan = () => ({ items: [{ action: 'skip', path: 'example' }] })
  await f.run('--repo', 'example', '--json')
  const report = JSON.parse(f.output[0])
  assert.equal(report.sessions, undefined)
  assert.equal(report.skippedCount, 1)
  assert.equal(report.applied, null)
  assert.deepEqual(f.metadata, [])
  assert.deepEqual(calls, [])
})

it('rejects conflicting options before listing, planning or applying, including direct calls', async () => {
  for (const args of [['--sessions', '--apply'], ['--apply', '--sessions'], ['--sessions', '--repo', 'repo']]) {
    const f = fixture({})
    await assert.rejects(f.run(...args), { code: 'commander.conflictingOption' })
    assert.deepEqual(f.metadata, [])
  }
  const f = fixture({})
  await assert.rejects(runWorktreeGc({ sessions: true, apply: true }, f.deps), /--apply/)
  assert.deepEqual(f.metadata, [])
  assert.deepEqual(calls, [])
})
