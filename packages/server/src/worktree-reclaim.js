// Person-initiated session-worktree reclamation. No scheduler calls this.
import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { lstatSync, readdirSync, readFileSync, realpathSync, unlinkSync } from 'node:fs'
import { lstat, open, opendir, readdir } from 'node:fs/promises'
import { constants } from 'node:fs'
import { setImmediate } from 'node:timers/promises'
import { performance } from 'node:perf_hooks'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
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
const git = async (cwd, args, options = COMMAND_OPTIONS, beforeSpawn) => {
  const result = await execFileWithGitConfig(GIT, ['-C', cwd, ...args], options, beforeSpawn)
  if (result.stderr?.trim()) throw new Error('Git reported uncertain state. Folder kept.')
  return result.stdout
}
const COMMIT_LIMIT = 100

async function mapLimited(items, action) {
  let next = 0
  const results = new Array(items.length)
  await Promise.all(Array.from({ length: Math.min(3, items.length) }, async () => {
    for (let i; (i = next++) < items.length;) results[i] = await action(items[i])
  }))
  return results
}

// Preserve the spelling until the OS has resolved links, including link/.. .
function canonicalPath(path) {
  let ancestor = isAbsolute(path) ? path : process.cwd() + sep + path
  const missing = []
  for (;;) {
    try { return resolve(realpathSync.native(ancestor), ...missing) } catch (err) {
      if (err.code !== 'ENOENT') throw err
      const end = ancestor.lastIndexOf(sep)
      if (end < 0 || ancestor === sep) throw err
      missing.unshift(ancestor.slice(end + 1))
      ancestor = ancestor.slice(0, end) || sep
    }
  }
}

export function worktreeContains(folder, path, { creation = false } = {}) {
  if (typeof path !== 'string' || typeof folder !== 'string') return false
  let parent, child
  try { parent = canonicalPath(folder); child = canonicalPath(path) } catch (err) {
    if (!creation) throw err
    // Admission must not replace an unrelated path's normal validation error.
    parent = resolve(folder); child = resolve(path)
  }
  return child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep)
}

export function worktreeOverlaps(folder, path, options) {
  return worktreeContains(folder, path, options) || worktreeContains(path, folder, options)
}

// Streams directories, never follows links, and yields even on cached metadata.
// One million entries / 60 seconds accommodates large dependency trees while
// bounding both work and memory. Exhaustion is a refusal, never a partial proof.
export async function folderEvidence(path, ignored, { entries = 1_000_000, milliseconds = 60_000 } = {}) {
  const deadline = performance.now() + milliseconds
  let count = 0
  const hash = createHash('sha256')
  const roots = new Set(ignored.map(e => e.name.replace(/\/$/, '')))
  const pending = [['', false]]
  const budget = async (increment = 1) => {
    count += increment
    if (count > entries || performance.now() > deadline) throw new Error('Folder walk budget exceeded. Folder kept.')
    if (count % 128 === 0) await setImmediate()
  }
  while (pending.length) {
    const [directory, inherited] = pending.pop()
    const directoryStat = await lstat(join(path, directory))
    if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) throw new Error('Folder is linked or unreadable.')
    const names = []
    const dir = await opendir(join(path, directory))
    for await (const entry of dir) { await budget(); names.push(entry.name) }
    names.sort()
    if (directory && names.includes('HEAD') && names.includes('objects')) throw new Error(`Nested bare Git repository at ${JSON.stringify(directory)}. Folder kept.`)
    for (const name of names) {
      await budget(0)
      const rel = directory ? directory + '/' + name : name
      if (rel === '.git') continue
      if (name === '.git') throw new Error(`Nested Git repository or worktree pointer at ${JSON.stringify(directory)}. Folder kept.`)
      const stat = await lstat(join(path, rel), { bigint: true })
      const type = stat.isSymbolicLink() ? 'link' : stat.isDirectory() ? 'directory' : stat.isFile() ? 'file' : 'special'
      const isIgnored = inherited || roots.has(rel)
      if (isIgnored) hash.update(JSON.stringify([rel, type, stat.size.toString(), stat.mtimeNs.toString(), stat.ctimeNs.toString(), stat.ino.toString()]) + '\n')
      if (type === 'directory') pending.push([rel, isIgnored])
    }
  }
  await budget(0)
  return hash.digest('hex')
}

async function privateGitState(admin, path, git) {
  const names = await readdir(admin)
  // Git ignores logs/HEAD here, so a leftover one would hide the real history.
  if (names.includes('reftable')) throw new Error('HEAD history is stored in reftable format, which this command cannot read. Folder kept.')
  // AUTO_MERGE alone is not listed: Git also leaves it after a finished rebase.
  const paused = ['modules', 'rebase-merge', 'rebase-apply', 'sequencer', 'MERGE_HEAD', 'MERGE_AUTOSTASH', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG', 'BISECT_START', 'BISECT_HEAD', 'autostash']
  const state = paused.find(name => names.includes(name))
  if (state) throw new Error(`Private Git state (${state}). Folder kept.`)
  if ((await git(path, ['for-each-ref', '--format=%(refname)', 'refs/worktree', 'refs/bisect', 'refs/rewritten'])).trim()) {
    throw new Error('Private worktree refs. Folder kept.')
  }
  // Both sides of each HEAD reflog entry matter: the oldest retained entry
  // can be a reset whose old oid appears nowhere in `git reflog show` output.
  let history = []
  let log
  try {
    log = await open(join(admin, 'logs/HEAD'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = await log.stat()
    if (!stat.isFile() || stat.size > 4 * 1024 * 1024) throw new Error('HEAD history is too large or unreadable. Folder kept.')
    const buffer = Buffer.alloc(stat.size + 1)
    const { bytesRead } = await log.read(buffer, 0, buffer.length, 0)
    const after = await log.stat()
    if (bytesRead !== stat.size || stat.size !== after.size || stat.ctimeMs !== after.ctimeMs) throw new Error('HEAD history changed. Folder kept.')
    const text = buffer.subarray(0, bytesRead).toString('utf8')
    const lines = text ? text.split('\n') : []
    if (lines.length && lines.pop() !== '') throw new Error('HEAD history is unreadable. Folder kept.')
    if (lines.length > 10_000) throw new Error('HEAD history is too large. Folder kept.')
    for (const line of lines) {
      const match = /^([a-f0-9]{40}|[a-f0-9]{64}) ([a-f0-9]{40}|[a-f0-9]{64}) /.exec(line)
      if (!match) throw new Error('HEAD history is unreadable. Folder kept.')
      history.push(...match.slice(1).filter(oid => !/^0+$/.test(oid)))
    }
  } catch (err) {
    // Absent is not empty: with reflogs turned off, commits only this folder
    // remembers could not be shown.
    if (err.code === 'ENOENT') throw new Error('HEAD history is missing. Folder kept.')
    throw err
  } finally { await log?.close() }
  const revisions = ['HEAD', ...new Set(history), '--not', '--branches', '--tags', '--remotes']
  const total = Number((await git(path, ['rev-list', '--count', ...revisions])).trim())
  if (!Number.isSafeInteger(total) || total < 0) throw new Error('HEAD history is unreadable. Folder kept.')
  const commits = (await git(path, ['rev-list', `--max-count=${COMMIT_LIMIT}`, ...revisions])).trim().split('\n').filter(Boolean)
  const refs = await git(path, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads', 'refs/tags', 'refs/remotes'])
  return { lastReferenceCommits: commits, lastReferenceCommitTotal: total, historyHash: createHash('sha256').update(JSON.stringify([history, refs])).digest('hex') }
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
    this.walkBudget = deps.walkBudget
    this.platform = deps.platform || process.platform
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
    const row = { id, sizeKib: null, modifiedAt: null, ignored: [], blocker: null }
    try {
      if (!ID.test(id)) throw new Error('Choose an id from the server list.')
      // No lsof there, and nothing else proves the folder is unused.
      if (this.platform === 'win32') throw new Error('Removing session folders is not supported on Windows yet. Folder kept.')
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
      if (entries.some(e => e.path !== path && worktreeContains(path, e.path))) throw new Error('Another registered worktree is inside this folder. Folder kept.')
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
      if (report.kinds.some(kind => !['ignored', 'unreachable-commits'].includes(kind))) throw new Error(`Folder kept: ${describeUnsavedWork(report)}.`)
      // NUL records preserve whitespace/newlines in ignored names. Include EVERY
      // top-level ignored entry, rather than the strict report's capped samples.
      row.ignored = await this.ignoredEntries(path)
      row.ignoredHash = await folderEvidence(path, row.ignored, this.walkBudget)
      Object.assign(row, await privateGitState(admin, path, this.git))
      if (report.kinds.includes('ignored') !== (row.ignored.length > 0)) throw new Error('Folder changed. Inspect it again.')
      plainDirectory(path)
      const finalStat = await lstat(path)
      if (finalStat.dev !== stat.dev || finalStat.ino !== stat.ino) throw new Error('Folder changed. Inspect it again.')
      if (this.manager.worktreeInUse(id, path) || this.orchestration?.usesWorktree(path, id)) throw new Error('A session or orchestration run uses this folder.')
      row.repo = repo
      row.identity = `${stat.dev}:${stat.ino}:${entry.head}`
    } catch (err) {
      row.blocker = err.code || err.status != null ? 'Folder state is unreadable. Folder kept.'
        : err.message || 'Folder state is unknown. Folder kept.'
    }
    return row
  }

  async list() {
    let base
    try { base = lstatSync(this.base) } catch (err) {
      // No session worktree has been created on this server yet.
      if (err.code === 'ENOENT') return { rows: [] }
      throw err
    }
    if (base.isSymbolicLink()) return { rows: [], message: 'The worktrees folder is a link; not listed.' }
    plainDirectory(this.base)
    const rows = await mapLimited(readdirSync(this.base).filter(id => ID.test(id) || /^\.removing-[a-f0-9]{32}$/.test(id)).sort(), async id => {
      const row = { id, sizeKib: null, modifiedAt: null, check: 'Not checked yet', blocker: null }
      try {
        if (id.startsWith('.removing-')) {
          row.path = join(this.base, id)
          row.blocker = 'Interrupted removal. Manual recovery required; this command keeps it.'
          return row
        }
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

  async remove({ id, receipt, confirmed, confirmIgnored, confirmHistory }, authorized = () => true) {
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
        if (row.lastReferenceCommitTotal && confirmHistory !== true) throw new Error('Confirm commits losing their last reference first. Folder kept.')
        if (row.ignored.length && confirmIgnored !== true) throw new Error('Confirm the ignored entries first. Folder kept.')
        if (this.fingerprint(row) !== expected) throw new Error('Folder changed. Inspect it again.')
        return row
      }
      // The reservation spans every await, including removal and failure reporting.
      // Restore/destroy also share the session mutex.
      const row = await check()
      // Repeat registration, private Git history, recursive inventory and use checks.
      await check()
      this.receipts.delete(receipt)
      const removing = join(this.base, `.removing-${id}`)
      const authorize = () => {
        if (!authorized()) throw new Error('Not authorized. Folder kept.')
      }
      try {
        await this.git(row.repo, ['worktree', 'move', path, removing], COMMAND_OPTIONS, () => {
          authorize()
          try { lstatSync(removing) } catch (err) { if (err.code === 'ENOENT') return; throw err }
          throw new Error('Interrupted removal already exists. Folder kept.')
        })
      } catch {
        // A killed move may have completed its rename before losing its reply.
        try {
          await lstat(removing)
          return this.stateAfterFailure(removing, id, row.repo)
        } catch (err) {
          return this.stateAfterFailure(err.code === 'ENOENT' ? path : removing, id, row.repo)
        }
      }
      try {
        await this.git(row.repo, ['worktree', 'remove', removing], REMOVE_OPTIONS, authorize)
      } catch (err) {
        // Only a normal Git refusal with *identical* surviving evidence permits
        // rollback. Killed/uncertain removals stay quarantined across restart.
        if (!err.killed && !err.signal && Number.isInteger(err.code) && err.code > 0) {
          try {
            const report = await worktreeUnsavedWorkReportAsync(removing, { git: this.git })
            const ignored = await this.ignoredEntries(removing)
            const admin = (await this.git(removing, ['rev-parse', '--absolute-git-dir'])).trim()
            const evidence = await privateGitState(admin, removing, this.git)
            const stat = await lstat(removing)
            if (report.kinds.every(k => ['ignored', 'unreachable-commits'].includes(k)) &&
                row.identity.startsWith(`${stat.dev}:${stat.ino}:`) &&
                JSON.stringify(ignored) === JSON.stringify(row.ignored) &&
                await folderEvidence(removing, ignored, this.walkBudget) === row.ignoredHash &&
                JSON.stringify(evidence.lastReferenceCommits) === JSON.stringify(row.lastReferenceCommits) &&
                evidence.lastReferenceCommitTotal === row.lastReferenceCommitTotal && evidence.historyHash === row.historyHash) {
              await this.git(row.repo, ['worktree', 'move', removing, path], COMMAND_OPTIONS, authorize)
              return this.stateAfterFailure(path, id, row.repo)
            }
          } catch { /* uncertainty keeps the quarantined name */ }
        }
        return this.stateAfterFailure(removing, id, row.repo)
      }
      try { await lstat(removing); return this.stateAfterFailure(removing, id, row.repo) } catch (err) {
        if (err.code !== 'ENOENT') return this.stateAfterFailure(removing, id, row.repo)
      }
      try { unlinkSync(join(this.base, `.keep-${id}`)) } catch (err) {
        if (err.code !== 'ENOENT') return { ok: false, message: 'Folder removed. Retention marker could not be removed.' }
      }
      return { ok: true, message: "Folder removed. Branches kept; this folder's private Git history is gone." }
    })
  }

  async stateAfterFailure(path, id, repo) {
    const state = p => { try { lstatSync(p); return 'present' } catch (err) { return err.code === 'ENOENT' ? 'absent' : 'unknown' } }
    let registration = 'unknown'
    try {
      if (repo) registration = parseWorktreeList(await this.git(repo, ['worktree', 'list', '--porcelain'])).some(e => e.path === path) ? 'present' : 'absent'
    } catch { /* report unknown */ }
    return { ok: false, message: `Removal failed at ${path}. Folder ${state(path)}; registration ${registration}; retention marker ${state(join(this.base, `.keep-${id}`))}. Branches kept.` }
  }
}
