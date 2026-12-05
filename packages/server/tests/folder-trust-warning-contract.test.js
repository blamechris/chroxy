import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync, chmodSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { FOLDER_TRUST_BLOCKING_WARNING, FOLDER_TRUST_WARNING_PREFIX } from '@chroxy/protocol'
import {
  scanFolderSettings,
  setWorkerForTest,
  invalidateFolderTrustCache,
  getFolderTrustStateForDisplay,
  getFolderTrustStateForLaunch,
  trustFolder,
  MAX_NESTED_DEPTH,
} from '../src/folder-trust.js'
import { SKIP_NO_SYMLINK } from './helpers/symlink-support.js'

/**
 * #9516: the daemon's REAL warnings for an incomplete review must be the ones the clients
 * treat as blocking. Every case builds a real untrustable summary (a temp-dir fixture, or the
 * display/launch fallbacks) and asserts that EVERY warning it carries matches the rule that
 * store-core's `folderTrustSplitWarnings` uses (the same `FOLDER_TRUST_BLOCKING_WARNING`
 * from @chroxy/protocol, which the daemon also builds its text from). Each fixture holds only
 * hard problems, so there is no `summarizeConfig` note to exclude.
 */

const HANG_WORKER = new URL('./fixtures/folder-trust-hang-worker.mjs', import.meta.url)
const CRASH_WORKER = new URL('./fixtures/folder-trust-crash-worker.mjs', import.meta.url)
// chmod 000 cannot make a directory unreadable on Windows, or to a process running as root.
const CANNOT_CHMOD_UNREADABLE = process.platform === 'win32' || process.getuid?.() === 0

let root
let saved

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'folder-trust-contract-')))
  saved = { c: process.env.CHROXY_CONFIG_DIR, k: process.env.CLAUDE_CONFIG_DIR }
  process.env.CHROXY_CONFIG_DIR = join(root, 'chroxy')
  process.env.CLAUDE_CONFIG_DIR = join(root, 'claude')
  mkdirSync(process.env.CLAUDE_CONFIG_DIR, { recursive: true })
  invalidateFolderTrustCache()
})

afterEach(() => {
  setWorkerForTest()
  for (const [k, v] of [['CHROXY_CONFIG_DIR', saved.c], ['CLAUDE_CONFIG_DIR', saved.k]]) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  rmSync(root, { recursive: true, force: true })
  invalidateFolderTrustCache()
})

const folder = (name) => {
  const dir = join(root, name)
  mkdirSync(dir, { recursive: true })
  return dir
}
const file = (path, content = 'x') => {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, content)
}

function assertAllBlocking(summary, label) {
  assert.equal(summary.untrustable, true, `${label}: untrustable`)
  assert.ok(summary.warnings.length > 0, `${label}: has warnings`)
  const stray = summary.warnings.filter((w) => !FOLDER_TRUST_BLOCKING_WARNING.test(w))
  assert.deepEqual(stray, [], `${label}: every warning of an incomplete scan is a blocking reason`)
}

// The warning kinds a summary carries (the keys of the shared prefix table, plus 'moreProblems').
function kindsOf(summary) {
  const kinds = new Set()
  for (const w of summary.warnings) {
    for (const [kind, prefix] of Object.entries(FOLDER_TRUST_WARNING_PREFIX)) if (w.startsWith(prefix)) kinds.add(kind)
    if (/^\d+ more problems not shown$/.test(w)) kinds.add('moreProblems')
  }
  return kinds
}

describe('the daemon\'s real incomplete-review warnings are the clients\' blocking warnings (#9516)', () => {
  it('a file over the per-file limit', () => {
    file(join(folder('big'), '.mcp.json'), '{"mcpServers":{}}')
    assertAllBlocking(scanFolderSettings(join(root, 'big'), { maxFileBytes: 4 }).summary, 'file limit')
  })

  it('an unreadable directory', { skip: CANNOT_CHMOD_UNREADABLE }, () => {
    const dir = folder('locked')
    mkdirSync(join(dir, '.claude', 'skills', 'locked'), { recursive: true })
    chmodSync(join(dir, '.claude', 'skills', 'locked'), 0o000)
    try {
      assertAllBlocking(scanFolderSettings(dir).summary, 'unreadable')
    } finally {
      chmodSync(join(dir, '.claude', 'skills', 'locked'), 0o755)
    }
  })

  it('a dangling symlink', { skip: SKIP_NO_SYMLINK }, () => {
    const dir = folder('dangling')
    mkdirSync(join(dir, '.claude', 'commands'), { recursive: true })
    symlinkSync(join(dir, 'missing.md'), join(dir, '.claude', 'commands', 'gone.md'))
    assertAllBlocking(scanFolderSettings(dir).summary, 'dangling symlink')
  })

  it('a nested-search directory cap, an entry cap, the wall-clock budget and the depth cap', () => {
    const dirs = folder('dirs')
    for (let i = 0; i < 6; i++) mkdirSync(join(dirs, `d${i}`), { recursive: true })
    assertAllBlocking(scanFolderSettings(dirs, { maxNestedDirs: 3 }).summary, 'directory cap')

    const entries = folder('entries')
    for (let i = 0; i < 20; i++) file(join(entries, 'many', `f${i}.txt`))
    assertAllBlocking(scanFolderSettings(entries, { maxNestedEntries: 10 }).summary, 'entry cap')

    const slow = folder('slow')
    for (let i = 0; i < 5; i++) mkdirSync(join(slow, `d${i}`), { recursive: true })
    assertAllBlocking(scanFolderSettings(slow, { nestedBudgetMs: -1 }).summary, 'time budget')

    const deep = folder('deep')
    mkdirSync(join(deep, ...Array.from({ length: MAX_NESTED_DEPTH + 2 }, () => 'n')), { recursive: true })
    assertAllBlocking(scanFolderSettings(deep).summary, 'depth cap')
  })

  it('more than ten problems: ten reasons and the "N more problems not shown" line', () => {
    const dir = folder('many-problems')
    for (let i = 0; i < 13; i++) file(join(dir, '.claude', 'commands', `c${i}.md`), 'long enough')
    const { summary } = scanFolderSettings(dir, { maxFileBytes: 2 })
    assertAllBlocking(summary, 'more than ten')
    assert.equal(summary.warnings.length, 11)
    assert.equal(summary.warnings[10], '3 more problems not shown')
  })

  it('a display scan that timed out, a launch scan that failed, and a folder with no trust record', async () => {
    setWorkerForTest({ url: HANG_WORKER, timeoutMs: (cwd) => (cwd.includes('hang') ? 150 : 30_000) })
    const hung = await getFolderTrustStateForDisplay(folder('hang-display'))
    assertAllBlocking(hung.summary, 'display timeout')

    const untrusted = await getFolderTrustStateForLaunch(folder('never-trusted'))
    assertAllBlocking(untrusted.summary, 'launch, no trust record')

    setWorkerForTest({ url: CRASH_WORKER, timeoutMs: 30_000 })
    const crashing = folder('exit-launch')
    const trusted = await trustFolder(crashing, scanFolderSettings(crashing).digest)
    assert.equal(trusted.ok, true, 'the fixture folder is trusted, so the launch scan runs in the worker')
    const failed = await getFolderTrustStateForLaunch(crashing)
    assertAllBlocking(failed.summary, 'launch, worker died')
  })

  it('a note from summarizeConfig is NOT a blocking warning (control)', () => {
    const dir = folder('soft')
    file(join(dir, '.mcp.json'), '{ not json')
    const { summary } = scanFolderSettings(dir)
    assert.equal(summary.untrustable, false)
    assert.ok(summary.warnings.length > 0)
    for (const w of summary.warnings) assert.equal(FOLDER_TRUST_BLOCKING_WARNING.test(w), false, w)
  })

  it('every warning kind in the shared module is produced by a real scan', async () => {
    // Builds its own scans, so it passes alone under --test-name-pattern.
    const seen = new Set()
    const record = (summary) => { for (const k of kindsOf(summary)) seen.add(k) }

    file(join(folder('cov-big'), '.mcp.json'), '{"mcpServers":{}}')
    record(scanFolderSettings(join(root, 'cov-big'), { maxFileBytes: 4 }).summary) // cannotReview

    const dirs = folder('cov-dirs')
    for (let i = 0; i < 6; i++) mkdirSync(join(dirs, `d${i}`), { recursive: true })
    record(scanFolderSettings(dirs, { maxNestedDirs: 3 }).summary) // tooLarge

    const many = folder('cov-many')
    for (let i = 0; i < 13; i++) file(join(many, '.claude', 'commands', `c${i}.md`), 'long enough')
    record(scanFolderSettings(many, { maxFileBytes: 2 }).summary) // moreProblems

    record((await getFolderTrustStateForLaunch(folder('cov-never-trusted'))).summary) // notTrusted

    setWorkerForTest({ url: CRASH_WORKER, timeoutMs: 30_000 })
    // The folder name must contain "exit": fixtures/folder-trust-crash-worker.mjs ends the worker thread for such a path.
    const crashing = folder('cov-exit')
    assert.equal((await trustFolder(crashing, scanFolderSettings(crashing).digest)).ok, true)
    record((await getFolderTrustStateForLaunch(crashing)).summary) // couldNotReview

    for (const kind of [...Object.keys(FOLDER_TRUST_WARNING_PREFIX), 'moreProblems']) {
      assert.ok(seen.has(kind), `no real scan produced the "${kind}" warning`)
    }
  })
})
