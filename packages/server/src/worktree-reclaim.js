// Person-initiated session-worktree reclamation. No scheduler calls this.
import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { lstatSync, readdirSync, readFileSync, realpathSync, unlinkSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { chroxyWorktreeRepoPath } from '@chroxy/protocol/project'
import { configPath } from './config-dir.js'
import { execFileWithGitConfig } from './git-hardening.js'
import { GIT } from './git.js'
import { assertHostGitAllowed } from './session-isolation.js'
import { worktreeUnsavedWorkReportAsync, describeUnsavedWork, parseWorktreeList } from './worktree-gc.js'

const ID = /^[a-f0-9]{32}$/
const COMMAND_OPTIONS = { encoding: 'utf8', timeout: 30_000, maxBuffer: 4 * 1024 * 1024, killSignal: 'SIGKILL' }
const run = (command, args) => new Promise((resolve, reject) => {
  execFile(command, args, COMMAND_OPTIONS, (err, stdout, stderr) => {
    if (err) reject(Object.assign(err, { stdout, stderr }))
    else resolve(stdout)
  })
})
// Killing a removal partway leaves a half-deleted folder that reads as modified,
// so removal gets far longer than the read-only checks.
const REMOVE_OPTIONS = { ...COMMAND_OPTIONS, timeout: 30 * 60_000 }
const git = async (cwd, args, options = COMMAND_OPTIONS) => (await execFileWithGitConfig(GIT, ['-C', cwd, ...args], options)).stdout
const COMMIT_LIMIT = 100

async function mapLimited(items, action) {
  let next = 0
  const results = new Array(items.length)
  await Promise.all(Array.from({ length: Math.min(3, items.length) }, async () => {
    for (let i; (i = next++) < items.length;) results[i] = await action(items[i])
  }))
  return results
}

export function worktreeContains(folder, path) {
  if (typeof path !== 'string') return false
  const absolute = resolve(path)
  // Sessions may name this folder through an alias. Resolve existing ancestors
  // too, so a not-yet-created child below an alias cannot evade the reservation.
  let ancestor = absolute
  for (;;) {
    try {
      const canonical = resolve(realpathSync(ancestor), relative(ancestor, absolute))
      return canonical === folder || canonical.startsWith(folder + sep)
    } catch (err) {
      if (err.code !== 'ENOENT' || dirname(ancestor) === ancestor) throw err
      ancestor = dirname(ancestor)
    }
  }
}

// Check every ancestor as well as the leaf. Never traverse a linked base.
function plainDirectory(path) {
  for (let p = path; ; p = dirname(p)) {
    if (!lstatSync(p).isDirectory() || lstatSync(p).isSymbolicLink()) throw new Error('Folder is linked or unreadable.')
    if (dirname(p) === p) break
  }
}

async function sizeKib(path, exec) {
  try {
    const output = (await exec('du', ['-sk', path])).trim()
    if (!output) return null
    const value = Number(output.split(/\s+/)[0])
    return Number.isFinite(value) && value >= 0 ? value : null
  } catch { return null }
}

export async function assertNoWorktreeProcesses(path, exec = run) {
  try {
    const output = await exec('lsof', ['-nP', '-Fpn', '+D', path])
    if (output.trim()) throw new Error('A process is using this folder.')
    // lsof's documented no-match exit is 1. A success with no records is unknown.
    throw new Error('Could not check processes. Folder kept.')
  } catch (err) {
    // macOS lsof can emit matches and still exit 1. A match always means keep.
    if (String(err.stdout || '').trim()) throw new Error('A process is using this folder.')
    if (!err.killed && !err.signal && (err.code ?? err.status) === 1 && !String(err.stdout || '').trim() && !String(err.stderr || '').trim()) return
    if (err.message === 'A process is using this folder.') throw err
    throw new Error('Could not check processes. Folder kept.')
  }
}

export class WorktreeReclaimer {
  constructor(manager, orchestration = null, deps = {}) {
    this.manager = manager
    this.orchestration = orchestration
    this.base = resolve(manager._worktreeBase || configPath('worktrees'))
    this.git = deps.git || git
    this.run = deps.run || run
    this.checkProcesses = deps.checkProcesses || (path => assertNoWorktreeProcesses(path, this.run))
    this.receipts = new Map()
  }

  async exclusive(id, action) {
    if (this.busy) throw new Error('Another worktree check or removal is running. Try again later.')
    if (typeof id !== 'string' || !ID.test(id)) throw new Error('Choose an id from the server list.')
    this.busy = true
    try { return await this.manager.withWorktreeReclaimLock(id, action) } finally { this.busy = false }
  }

  async inspect(id, authorized = () => true) {
    return this.exclusive(id, async () => {
      if (!authorized()) throw new Error('Not authorized. Folder kept.')
      const row = await this.details(id)
      if (!authorized()) throw new Error('Not authorized. Folder kept.')
      for (const [key, value] of this.receipts) if (value.expires < Date.now()) this.receipts.delete(key)
      while (this.receipts.size >= 16) this.receipts.delete(this.receipts.keys().next().value)
      const receipt = randomBytes(24).toString('hex')
      this.receipts.set(receipt, { id, expires: Date.now() + 5 * 60_000, fingerprint: this.fingerprint(row) })
      return { row, receipt }
    })
  }

  async details(id) {
    const row = { id, sizeKib: null, modifiedAt: null, ignored: [], localOnlyCommits: [], blocker: null }
    try {
      if (!ID.test(id)) throw new Error('Choose an id from the server list.')
      plainDirectory(this.base)
      const path = join(this.base, id)
      plainDirectory(path)
      const stat = lstatSync(path)
      row.modifiedAt = Number.isFinite(stat.mtimeMs) ? stat.mtime.toISOString() : null
      row.sizeKib = await sizeKib(path, this.run)
      if (this.manager.worktreeInUse(id, path) || this.orchestration?.usesWorktree(path, id)) throw new Error('A session or orchestration run uses this folder.')
      await this.checkProcesses(path)
      const pointer = lstatSync(join(path, '.git'))
      if (!pointer.isFile() || pointer.isSymbolicLink() || pointer.size > 4096) throw new Error('Worktree registration could not be verified.')
      const repo = chroxyWorktreeRepoPath(path)
      if (!repo) throw new Error('Worktree registration could not be verified.')
      assertHostGitAllowed(path)
      assertHostGitAllowed(repo)
      plainDirectory(repo)
      const entries = parseWorktreeList(await this.git(repo, ['worktree', 'list', '--porcelain']))
      const entry = entries.slice(1).find(e => e.path === path)
      const common = (await this.git(path, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim()
      const admin = (await this.git(path, ['rev-parse', '--absolute-git-dir'])).trim()
      plainDirectory(admin)
      const backPointer = lstatSync(join(admin, 'gitdir'))
      if (!backPointer.isFile() || backPointer.isSymbolicLink() || backPointer.size > 4096) throw new Error('Worktree registration could not be verified.')
      if (!entry || entry.locked || entry.prunable || realpathSync(common) !== realpathSync(join(repo, '.git')) ||
          resolve(admin, readFileSync(join(admin, 'gitdir'), 'utf8').trim()) !== join(path, '.git')) {
        throw new Error('Worktree registration could not be verified.')
      }
      const report = await worktreeUnsavedWorkReportAsync(path, { git: this.git })
      if (report.kinds.some(kind => kind !== 'ignored')) throw new Error(`Folder kept: ${describeUnsavedWork(report)}.`)
      // NUL records preserve whitespace/newlines in ignored names. Include EVERY
      // top-level ignored entry, rather than the strict report's capped samples.
      row.ignored = await this.ignoredEntries(path)
      if (report.kinds.includes('ignored') !== (row.ignored.length > 0)) throw new Error('Folder changed. Inspect it again.')
      const commits = (await this.git(path, ['log', '--format=%H', `--max-count=${COMMIT_LIMIT + 1}`, 'HEAD', '--not', '--remotes', '--tags'])).trim().split('\n').filter(Boolean)
      const branches = (await this.git(path, ['for-each-ref', '--contains=HEAD', '--format=%(refname:short)', 'refs/heads/'])).trim().split('\n').filter(Boolean)
      row.localOnlyCommits = commits.slice(0, COMMIT_LIMIT).map(commit => ({ commit, branches }))
      row.localOnlyCommitsTruncated = commits.length > COMMIT_LIMIT
      row.repo = repo
      row.identity = `${stat.dev}:${stat.ino}:${entry.head}`
    } catch (err) {
      row.blocker = err.code || err.status != null ? 'Folder state is unreadable. Folder kept.'
        : err.message || 'Folder state is unknown. Folder kept.'
    }
    return row
  }

  async list() {
    if (lstatSync(this.base).isSymbolicLink()) return { rows: [], message: 'The worktrees folder is a link; not listed.' }
    plainDirectory(this.base)
    const rows = await mapLimited(readdirSync(this.base).filter(id => ID.test(id)).sort(), async id => {
      const row = { id, sizeKib: null, modifiedAt: null, check: 'Not checked yet', blocker: null }
      try {
        const path = join(this.base, id)
        plainDirectory(path)
        const stat = lstatSync(path)
        row.modifiedAt = Number.isFinite(stat.mtimeMs) ? stat.mtime.toISOString() : null
        if (this.manager.worktreeInUse(id, path) || this.orchestration?.usesWorktree(path, id)) row.blocker = 'A session or orchestration run uses this folder.'
        row.sizeKib = await sizeKib(path, this.run)
      } catch { row.blocker = 'Folder is linked or unreadable.' }
      return row
    })
    return { rows }
  }

  fingerprint(row) {
    return createHash('sha256').update(JSON.stringify(row)).digest('hex')
  }

  async ignoredEntries(path) {
    const names = (await this.git(path, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'])).split('\0').filter(Boolean)
    return mapLimited(names, async name => ({ name, sizeKib: await sizeKib(join(path, name), this.run) }))
  }

  async remove({ id, receipt, confirmed, confirmIgnored }, authorized = () => true) {
    return this.exclusive(id, async () => {
      const inspected = this.receipts.get(receipt)
      if (inspected?.id !== id || inspected.expires < Date.now()) throw new Error('Choose an id from a fresh inspection.')
      const expected = inspected.fingerprint
      if (confirmed !== true) throw new Error('Confirmation is required. Folder kept.')
      const path = join(this.base, id)
      const check = async () => {
        if (!authorized()) throw new Error('Not authorized. Folder kept.')
        const row = await this.details(id)
        if (row.blocker) throw new Error(row.blocker)
        if (row.ignored.length && confirmIgnored !== true) throw new Error('Confirm the ignored entries first. Folder kept.')
        if (this.fingerprint(row) !== expected) throw new Error('Folder changed. Inspect it again.')
        return row
      }
      // The reservation spans every await, including removal and failure reporting.
      // Restore/destroy also share the session mutex.
      const finalCheck = async row => {
        await this.checkProcesses(path)
        if (this.manager.worktreeInUse(id, path) || this.orchestration?.usesWorktree(path, id)) throw new Error('A session or orchestration run uses this folder.')
        if (!authorized()) throw new Error('Not authorized. Folder kept.')
        const final = await worktreeUnsavedWorkReportAsync(path, { git: this.git })
        if (final.kinds.some(kind => kind !== 'ignored') || final.kinds.includes('ignored') !== (row.ignored.length > 0)) {
          throw new Error('Folder changed or unreadable. Folder kept.')
        }
        if (JSON.stringify(await this.ignoredEntries(path)) !== JSON.stringify(row.ignored)) throw new Error('Folder changed. Inspect it again.')
        plainDirectory(path)
        const stat = lstatSync(path)
        if (!row.identity.startsWith(`${stat.dev}:${stat.ino}:`)) throw new Error('Folder changed. Inspect it again.')
        if (!authorized()) throw new Error('Not authorized. Folder kept.')
      }
      const row = await check()
      await finalCheck(row)
      this.receipts.delete(receipt)
      try {
        await this.git(row.repo, ['worktree', 'remove', path], REMOVE_OPTIONS)
      } catch (err) {
        if (err.killed || err.signal || err.code === 'ETIMEDOUT') return this.stateAfterFailure(path, id, row.repo)
        // Prefer Git's non-forced path even for confirmed ignored content.
        // If Git requires force, all evidence must still match the displayed
        // folder and the strict scan must still find ONLY ignored entries.
        if (!row.ignored.length) return this.stateAfterFailure(path, id, row.repo)
        try {
          const retry = await check()
          await finalCheck(retry)
          await this.git(row.repo, ['worktree', 'remove', '--force', path], REMOVE_OPTIONS)
        } catch { return this.stateAfterFailure(path, id, row.repo) }
      }
      try { lstatSync(path); return this.stateAfterFailure(path, id, row.repo) } catch (err) {
        if (err.code !== 'ENOENT') return this.stateAfterFailure(path, id, row.repo)
      }
      try { unlinkSync(join(this.base, `.keep-${id}`)) } catch (err) {
        if (err.code !== 'ENOENT') return { ok: false, message: 'Folder removed. Retention marker could not be removed.' }
      }
      return { ok: true, message: 'Folder removed. Branches kept.' }
    })
  }

  async stateAfterFailure(path, id, repo) {
    const state = p => { try { lstatSync(p); return 'present' } catch (err) { return err.code === 'ENOENT' ? 'absent' : 'unknown' } }
    let registration = 'unknown'
    try {
      if (repo) registration = parseWorktreeList(await this.git(repo, ['worktree', 'list', '--porcelain'])).some(e => e.path === path) ? 'present' : 'absent'
    } catch { /* report unknown */ }
    return { ok: false, message: `Removal failed. Folder ${state(path)}; registration ${registration}; retention marker ${state(join(this.base, `.keep-${id}`))}. Branches kept.` }
  }
}
