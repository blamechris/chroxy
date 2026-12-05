// #9527: who else has a Claude conversation open. Fixture registries only —
// never the real ~/.claude/sessions.
import { describe, it, beforeEach, afterEach, mock } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readdirSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { findLiveClaudeHolder, readLiveClaudeHolders, isPidAlive, describeHolderHost } from '../src/conversation-owners.js'

const CONV = '11111111-2222-3333-4444-555555555555'
const OTHER = '99999999-8888-7777-6666-555555555555'

describe('conversation-owners (#9527)', () => {
  let root
  let dir
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'chroxy-owners-'))
    dir = join(root, 'sessions')
    mkdirSync(dir)
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  const row = (pid, doc) => writeFileSync(join(dir, `${pid}.json`), typeof doc === 'string' ? doc : JSON.stringify(doc))
  const alive = (...pids) => (pid) => pids.includes(pid)

  it('reports a live holder with its host', () => {
    row(101, { pid: 101, sessionId: CONV, entrypoint: 'claude-desktop', status: 'idle' })
    const r = findLiveClaudeHolder(CONV, { dir, isAlive: alive(101) })
    assert.deepEqual(r, { state: 'held', pid: 101, host: 'claude-desktop' })
  })

  it('matches any casing of the conversation id, in the row and in the lookup', () => {
    const id = 'abcdef01-2222-3333-4444-5555555555ab'
    row(101, { sessionId: id.toUpperCase(), entrypoint: 'cli' })
    row(102, { sessionId: id.replace('ab', 'cd'), entrypoint: 'cli' })
    assert.equal(findLiveClaudeHolder(id, { dir, isAlive: alive(101) }).state, 'held')
    assert.equal(findLiveClaudeHolder(id.replace('ab', 'cd').toUpperCase(), { dir, isAlive: alive(102) }).state, 'held')
  })

  it('ignores a row whose process is gone (a crashed claude leaves its file)', () => {
    row(101, { sessionId: CONV, entrypoint: 'cli' })
    assert.deepEqual(findLiveClaudeHolder(CONV, { dir, isAlive: alive() }), { state: 'free' })
  })

  it('is free when only other conversations are open', () => {
    row(101, { sessionId: OTHER, entrypoint: 'cli' })
    assert.deepEqual(findLiveClaudeHolder(CONV, { dir, isAlive: alive(101) }), { state: 'free' })
  })

  it('is free when the registry directory does not exist', () => {
    assert.deepEqual(findLiveClaudeHolder(CONV, { dir: join(root, 'missing'), isAlive: alive(1) }), { state: 'free' })
  })

  it('is unknown, never free, when a LIVE row cannot be parsed', () => {
    row(101, '{not json')
    const r = findLiveClaudeHolder(CONV, { dir, isAlive: alive(101) })
    assert.equal(r.state, 'unknown')
    assert.ok(/live process 101/.test(r.reason))
  })

  it('is unknown when a live row has no sessionId (a changed format)', () => {
    row(101, { conversation: CONV })
    assert.equal(findLiveClaudeHolder(CONV, { dir, isAlive: alive(101) }).state, 'unknown')
  })

  it('ignores an unparseable row of a dead process', () => {
    row(101, '{not json')
    assert.deepEqual(findLiveClaudeHolder(CONV, { dir, isAlive: alive() }), { state: 'free' })
  })

  it('is unknown when the registry path is not a directory', () => {
    const file = join(root, 'file')
    writeFileSync(file, '')
    assert.equal(findLiveClaudeHolder(CONV, { dir: file, isAlive: alive() }).state, 'unknown')
  })

  it('never opens non-row files and never returns the raw entrypoint', () => {
    writeFileSync(join(dir, '101.abcdef.key'), 'secret')
    writeFileSync(join(dir, 'notes.json'), '{garbage')
    row(102, { sessionId: CONV, entrypoint: 'Weird Host/../x' })
    const snap = readLiveClaudeHolders({ dir, isAlive: alive(101, 102) })
    assert.equal(snap.ok, true)
    assert.deepEqual([...snap.holders.entries()], [[CONV, { pid: 102, host: 'other' }]])
  })

  it('writes nothing to the registry directory', () => {
    row(101, { sessionId: CONV, entrypoint: 'cli' })
    const before = readdirSync(dir).map((n) => [n, statSync(join(dir, n)).mtimeMs])
    findLiveClaudeHolder(CONV, { dir, isAlive: alive(101) })
    readLiveClaudeHolders({ dir, isAlive: alive(101) })
    assert.deepEqual(readdirSync(dir).map((n) => [n, statSync(join(dir, n)).mtimeMs]), before)
  })

  it('is unknown when a live pid names a directory instead of a file', () => {
    mkdirSync(join(dir, '101.json'))
    assert.equal(findLiveClaudeHolder(CONV, { dir, isAlive: alive(101) }).state, 'unknown')
  })

  it('is unknown when a live row is larger than the cap', () => {
    row(101, { sessionId: CONV, entrypoint: 'cli', pad: 'x'.repeat(70 * 1024) })
    assert.equal(findLiveClaudeHolder(CONV, { dir, isAlive: alive(101) }).state, 'unknown')
  })

  it('counts only live rows toward the row cap', () => {
    for (let pid = 1; pid <= 5; pid++) row(pid, { sessionId: `s-${pid}`, entrypoint: 'cli' })
    assert.equal(readLiveClaudeHolders({ dir, isAlive: alive(1, 2), maxRows: 2 }).ok, true, 'three stale rows must not trip the cap')
    assert.equal(readLiveClaudeHolders({ dir, isAlive: alive(1, 2, 3), maxRows: 2 }).ok, false)
  })

  it('reads the registry under CLAUDE_CONFIG_DIR by default', () => {
    row(process.pid, { sessionId: CONV, entrypoint: 'claude-desktop' })
    const prev = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = root
    try {
      assert.deepEqual(findLiveClaudeHolder(CONV), { state: 'held', pid: process.pid, host: 'claude-desktop' })
    } finally {
      if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = prev
    }
  })

  it('isPidAlive: EPERM (another user\'s process) counts as alive, ESRCH does not', () => {
    const kill = mock.method(process, 'kill', (pid) => {
      const err = new Error('x')
      err.code = pid === 7 ? 'EPERM' : 'ESRCH'
      throw err
    })
    try {
      assert.equal(isPidAlive(7), true)
      assert.equal(isPidAlive(8), false)
    } finally {
      kill.mock.restore()
    }
  })

  it('isPidAlive: this process is alive, an absurd pid is not', () => {
    assert.equal(isPidAlive(process.pid), true)
    assert.equal(isPidAlive(0), false)
    assert.equal(isPidAlive(-5), false)
    assert.equal(isPidAlive(2 ** 31 - 2), false)
  })

  it('describeHolderHost names the known hosts', () => {
    assert.equal(describeHolderHost('claude-desktop'), 'the Claude desktop app')
    assert.equal(describeHolderHost('cli'), 'a Claude Code terminal session')
    assert.equal(describeHolderHost('chroxy'), 'another Chroxy session')
    assert.ok(/sdk-ts/.test(describeHolderHost('sdk-ts')))
  })
})
