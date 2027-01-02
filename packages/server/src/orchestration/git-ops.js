import { execFileWithGitConfig, sessionGitConfigArgs, assertSessionGitConfig } from '../git-hardening.js'
import { assertHostGitAllowed } from '../session-isolation.js'
/**
 * Git operations for the orchestration write path (epic #6691, step E-3).
 *
 * The safety primitives behind write-capable workers: create a per-subtask
 * branch in a worker's worktree, compute a capped review diff, auto-commit
 * before any teardown (so uncommitted work is never lost), and merge accepted
 * branches sequentially into a run-owned integration worktree. Landing the
 * result (into the user's branch, or a push) is ALWAYS a human action — this
 * module never touches the user's working tree, never checks out or merges into
 * the user's branch, and never contacts a remote.
 *
 * Hard rules baked in here:
 *  - Every git call is `execFile(GIT, [...args])` — never a shell string, so a
 *    branch name / path / conflict-file list can never inject a command.
 *  - `GIT` is the resolved binary (a bare 'git' is ENOENT under launchd's
 *    minimal PATH).
 *  - `worktree remove --force` + an rm fallback are used ONLY on orchestrator-
 *    owned worktrees under the injected worktrees root; user-adjacent
 *    reclamation is the GC reaper's job, not this module's.
 *  - Expected git failure modes (a merge conflict, a clean tree, a missing
 *    branch) are returned as structured results, not thrown.
 *
 * All collaborators (git binary, clock, fs, worktrees root) are injected via
 * `createGitOps(...)` so the suite can drive it against temp repos.
 */

import { join, resolve, sep } from 'node:path'
import { rmSync, mkdirSync, existsSync } from 'node:fs'
import { GIT } from '../git.js'
import { configDir } from '../config-dir.js'
import { assertSafeArgvValue } from '../utils/argv-safety.js'

const execFileAsync = execFileWithGitConfig

const DEFAULT_TIMEOUT_MS = 30_000
const DEFAULT_MAX_BUFFER = 8 * 1024 * 1024
// A raw `git diff`/`status` can be far larger than what we KEEP; buffer
// generously so a big real change is never misread as empty (we cap the KEPT
// bytes separately in computeCappedDiff).
const DIFF_MAX_BUFFER = 64 * 1024 * 1024

// Reject a ref/path that git would parse as an OPTION (leading '-') or that
// carries a NUL/newline — defense-in-depth so a caller can never turn a branch
// name into a git flag. execFile already blocks SHELL injection; this blocks
// ARGUMENT injection.
//
// #7290: the CHECK now lives in utils/argv-safety.js and is shared with
// ws-file-ops/reader.js. This wrapper exists only to translate its Error into
// a GitOpsError; both messages (`empty <kind>` / `unsafe <kind>: <json>`) are
// produced there, and orchestration-git-ops.test.js pins the `unsafe` half.
// Do not re-inline the check here — #7290 was filed because a SECOND, weaker
// spelling had grown in reader.js. A THIRD spelling — `rejectGitOptionLike`
// in environments/backends/k8s.js, scoped to gitRepo fields — was folded
// into the shared guard by #7869.
function assertSafeRef(name, kind = 'ref') {
  try {
    assertSafeArgvValue(name, kind)
  } catch (err) {
    // Only validation errors are expected here. Anything else would be a bug
    // inside the shared guard, so keep the original rather than silently
    // relabelling it as an unsafe ref. GitOpsError's constructor takes
    // { args, stderr } and does not forward `cause` to super(), so it is set
    // here rather than passed in — passing it would be dropped on the floor.
    const wrapped = new GitOpsError(err.message)
    wrapped.cause = err
    throw wrapped
  }
}

// Byte-accurate UTF-8 truncation that drops an incomplete trailing multibyte
// char (String.slice counts UTF-16 code units, so it can overshoot a byte
// budget ~3x on CJK content and split surrogate pairs into U+FFFD).
function byteSliceUtf8(str, maxBytes) {
  const buf = Buffer.from(str, 'utf8')
  if (buf.length <= maxBytes) return str
  // stream:true holds back an incomplete trailing sequence instead of emitting U+FFFD.
  return new TextDecoder('utf-8').decode(buf.subarray(0, maxBytes), { stream: true })
}

// Orchestrator commit identity — the daemon env has no configured git identity,
// so a bare `git commit` would fail. Passed per-invocation via `-c`, never
// written to any user config.
const ORCH_IDENTITY = { name: 'chroxy-orch', email: 'orch@chroxy.local' }

// Re-exported for the orchestration tests, which resolve the root the same way
// the provisioner does. The resolver itself lives in config-dir.js (#7052) —
// this module used to carry its own copy.
export { configDir }

/** The root the orphan sweep and the provisioner MUST agree on. Never `runs/`. */
export function defaultWorktreesRoot() {
  return join(configDir(), 'orchestration', 'worktrees')
}

export class GitOpsError extends Error {
  constructor(message, { args = null, stderr = null } = {}) {
    super(message)
    this.name = 'GitOpsError'
    this.code = 'GIT_OP_FAILED'
    this.args = args
    this.stderr = stderr
  }
}

export function createGitOps({ git = GIT, now = () => Date.now(), worktreesRoot = null, identity = ORCH_IDENTITY, fs = { rmSync, mkdirSync, existsSync } } = {}) {
  const gitBin = () => git
  const rootDir = () => worktreesRoot || defaultWorktreesRoot()

  const errText = (err) => (err?.stderr?.trim?.() || err?.message || String(err))

  // Run git; resolve { stdout, stderr } on success. On failure, resolve a
  // structured { failed:true, stderr, code } so callers can branch on expected
  // failure modes instead of try/catch everywhere.
  const run = async (args, { timeout = DEFAULT_TIMEOUT_MS, maxBuffer = DEFAULT_MAX_BUFFER } = {}) => {
    try {
      assertHostGitAllowed(args[0] === '-C' ? args[1] : process.cwd())
      const { stdout, stderr } = await execFileAsync(gitBin(), args, { timeout, maxBuffer })
      return { ok: true, stdout: stdout ?? '', stderr: stderr ?? '' }
    } catch (err) {
      return { ok: false, stdout: err?.stdout ?? '', stderr: errText(err), code: err?.code ?? null }
    }
  }
  // Run git; THROW on failure. For ops where a failure is genuinely unexpected.
  const runOrThrow = async (args, opts) => {
    const r = await run(args, opts)
    if (!r.ok) throw new GitOpsError(`git ${args.join(' ')} failed: ${r.stderr}`, { args, stderr: r.stderr })
    return r
  }

  // --- path single-source-of-truth ----------------------------------------

  const orchestrationWorktreesRoot = () => rootDir()
  const runWorktreesDir = (runId) => join(rootDir(), String(runId))
  const integrationWorktreePath = (runId) => join(rootDir(), String(runId), 'integration')

  // --- branch + HEAD -------------------------------------------------------

  const captureHead = async (dir) => {
    const r = await runOrThrow(['-C', dir, 'rev-parse', 'HEAD'])
    return { sha: r.stdout.trim() }
  }

  // A worker worktree is created DETACHED at HEAD; put it on a named branch.
  const createBranch = async (worktreePath, branchName) => {
    assertSafeRef(branchName, 'branch')
    const base = await captureHead(worktreePath)
    await runOrThrow(['-C', worktreePath, 'switch', '-c', branchName])
    return { branch: branchName, baseSha: base.sha }
  }

  const branchExists = async (repoDir, branchName) => {
    assertSafeRef(branchName, 'branch')
    const r = await run(['-C', repoDir, 'rev-parse', '--verify', '--quiet', `refs/heads/${branchName}`])
    return { exists: r.ok }
  }

  const deleteBranch = async (repoDir, branchName) => {
    assertSafeRef(branchName, 'branch')
    const r = await run(['-C', repoDir, 'branch', '-D', '--', branchName])
    return { deleted: r.ok }
  }

  // --- capped diff ---------------------------------------------------------

  // A reproducible, size-bounded review artifact: baseSha..headRef, per-file
  // and total byte caps with explicit truncation markers so a small worker
  // model isn't handed a 2MB patch.
  const computeCappedDiff = async ({ repoDir, baseSha, headRef = 'HEAD', maxBytes = 65_536, maxFileBytes = 8_192 }) => {
    // #7342: these were the only ref slots in this module that skipped the
    // guard every neighbour applies. `<base>..<head>` is a positional REVISION,
    // and a `--` separator does NOT protect one (measured in
    // utils/argv-safety.js: `git diff -O/etc/nope --` still reads the
    // orderfile), so rejection is the only correct shape. Both values come
    // from captureHead()'s rev-parse output today — this closes the gap before
    // a caller wires a client-supplied ref in. Unlike a git failure (returned
    // as a structured result below), an unsafe ref is a programming error and
    // throws.
    assertSafeRef(baseSha, 'base ref')
    assertSafeRef(headRef, 'head ref')
    const statR = await run(['-C', repoDir, 'diff', '--stat', `${baseSha}..${headRef}`], { maxBuffer: DIFF_MAX_BUFFER })
    const patchR = await run(['-C', repoDir, 'diff', `${baseSha}..${headRef}`], { maxBuffer: DIFF_MAX_BUFFER })
    const stat = statR.ok ? statR.stdout : ''
    // If the raw diff couldn't be produced/buffered, NEVER return an empty patch
    // as if clean — that would let a huge unreviewed change look like no change.
    // Report it honestly as truncated with an explicit marker.
    if (!patchR.ok) {
      return {
        stat,
        patch: `// diff unavailable (${patchR.stderr || 'exceeded buffer'})\n`,
        truncated: true,
        omittedFiles: [],
        includedFiles: [],
        error: patchR.stderr || 'diff_unavailable',
      }
    }
    const fullPatch = patchR.stdout

    // Split into per-file sections on the `diff --git` boundary.
    const sections = []
    const re = /(^|\n)(diff --git [^\n]*\n)/g
    const indices = []
    let m
    while ((m = re.exec(fullPatch)) !== null) indices.push(m.index + (m[1] ? 1 : 0))
    if (indices.length === 0 && fullPatch) sections.push(fullPatch)
    for (let i = 0; i < indices.length; i += 1) {
      const start = indices[i]
      const end = i + 1 < indices.length ? indices[i + 1] : fullPatch.length
      sections.push(fullPatch.slice(start, end))
    }

    const fileNameOf = (section) => {
      const fm = section.match(/^diff --git a\/(.+?) b\/(.+?)\n/)
      return fm ? fm[2] : (section.split('\n', 1)[0] || 'unknown').slice(0, 200)
    }

    let out = ''
    let truncated = false
    const includedFiles = []
    const omittedFiles = []
    for (const section of sections) {
      const name = fileNameOf(section)
      // Whole-file omission once the total budget is exhausted.
      if (Buffer.byteLength(out, 'utf8') >= maxBytes) {
        truncated = true
        omittedFiles.push(name)
        continue
      }
      let piece = section
      if (Buffer.byteLength(piece, 'utf8') > maxFileBytes) {
        // Byte-accurate truncation (not String.slice, which counts UTF-16 units
        // and overshoots the byte budget on multibyte content).
        const kept = byteSliceUtf8(piece, maxFileBytes)
        const omittedBytes = Buffer.byteLength(section, 'utf8') - Buffer.byteLength(kept, 'utf8')
        piece = `${kept}\n// … ${omittedBytes} bytes omitted (file diff truncated)\n`
        truncated = true
      }
      // Total-budget check after per-file truncation.
      if (Buffer.byteLength(out + piece, 'utf8') > maxBytes) {
        truncated = true
        omittedFiles.push(name)
        continue
      }
      out += piece
      includedFiles.push(name)
    }
    if (omittedFiles.length) out += `\n// omitted files (diff too large): ${omittedFiles.join(', ')}\n`

    return { stat, patch: out, truncated, omittedFiles, includedFiles }
  }

  // --- auto-commit (the load-bearing safety primitive) ---------------------

  // THROWS on a git-status failure rather than reporting clean — a false "clean"
  // would make autoCommit a no-op and let teardown delete uncommitted work. A
  // caller must treat an indeterminate tree as "do not destroy".
  const isDirty = async (worktreePath) => {
    const r = await runOrThrow(['-C', worktreePath, 'status', '--porcelain'], { maxBuffer: DIFF_MAX_BUFFER })
    return { dirty: r.stdout.trim().length > 0 }
  }

  // Commit everything in a worker worktree. Called ALWAYS before destroying an
  // implement worker (destroySession removes the worktree, deleting uncommitted
  // work). A clean tree is a no-op, not an error. --no-verify / --no-gpg-sign:
  // these are the daemon's OWN bookkeeping commits — they must not run the
  // user's pre-commit/commit-msg hooks (a rejecting hook would throw here and
  // lose the worker's output) or require a GPG key the daemon doesn't have.
  const autoCommit = async ({ worktreePath, subtaskId, message = null, identity: id = identity }) => {
    const { dirty } = await isDirty(worktreePath)
    if (!dirty) return { committed: false }
    await runOrThrow(['-C', worktreePath, 'add', '-A'])
    const msg = message || `chroxy-orch(${subtaskId}): auto-commit`
    await runOrThrow(['-C', worktreePath, '-c', `user.name=${id.name}`, '-c', `user.email=${id.email}`,
      'commit', '--no-verify', '--no-gpg-sign', '-m', msg])
    const head = await captureHead(worktreePath)
    return { committed: true, sha: head.sha }
  }

  // --- integration worktree + sequential merge -----------------------------

  const createIntegrationWorktree = async ({ repoDir, runId, branchName, baseSha }) => {
    assertSafeRef(branchName, 'branch')
    // #7342: `baseSha` is the final positional operand of `worktree add`, so a
    // dash-leading value would be read as an option there too.
    assertSafeRef(baseSha, 'base ref')
    const worktreePath = integrationWorktreePath(runId)
    fs.mkdirSync(runWorktreesDir(runId), { recursive: true })
    await runOrThrow(['-C', repoDir, 'worktree', 'add', '-b', branchName, worktreePath, baseSha])
    return { worktreePath, branch: branchName }
  }

  const conflictFiles = async (integrationWorktree) => {
    const r = await run(['-C', integrationWorktree, 'diff', '--name-only', '--diff-filter=U'])
    return r.ok ? r.stdout.split('\n').map((s) => s.trim()).filter(Boolean) : []
  }

  const mergeNoFf = async ({ integrationWorktree, branch, subtaskId, identity: id = identity }) => {
    assertSafeRef(branch, 'branch')
    // --no-verify / --no-gpg-sign for the same reason as autoCommit: the merge
    // commit is the daemon's bookkeeping, so a user commit-msg/pre-merge-commit
    // hook must not be able to reject it (that would look like a non-conflict
    // failure and wedge the integration worktree with MERGE_HEAD set).
    const r = await run(['-C', integrationWorktree, '-c', `user.name=${id.name}`, '-c', `user.email=${id.email}`,
      'merge', '--no-ff', '--no-verify', '--no-gpg-sign', '-m', `chroxy-orch: merge ${subtaskId}`, branch])
    if (r.ok) return { ok: true }
    const files = await conflictFiles(integrationWorktree)
    if (files.length > 0 || /conflict/i.test(r.stderr) || /conflict/i.test(r.stdout)) {
      return { ok: false, conflict: true, conflictFiles: files, stderr: r.stderr }
    }
    // A non-conflict merge failure is genuinely unexpected.
    throw new GitOpsError(`merge ${branch} failed: ${r.stderr}`, { stderr: r.stderr })
  }

  const abortMerge = async (integrationWorktree) => {
    const r = await run(['-C', integrationWorktree, 'merge', '--abort'])
    return { aborted: r.ok }
  }

  // --- teardown + reconcile ------------------------------------------------

  // Remove an ORCHESTRATOR-OWNED worktree. --force + the rm fallback are safe
  // ONLY under the worktrees root — this guard ENFORCES that invariant so a
  // corrupted ledger record or a buggy caller can never `rm -rf` the user's
  // repo, the ledger's runs/ dir, or any path outside the root. The root itself
  // is also refused (we only ever remove `<root>/<runId>/…`).
  const removeWorktree = async ({ repoDir, worktreePath }) => {
    const base = resolve(rootDir())
    const target = resolve(String(worktreePath || ''))
    if (target === base || !target.startsWith(base + sep)) {
      throw new GitOpsError(`refusing to remove a path outside the worktrees root: ${worktreePath}`)
    }
    assertHostGitAllowed(repoDir)
    assertHostGitAllowed(target)
    const config = await sessionGitConfigArgs(repoDir)
    assertSessionGitConfig(config)
    const r = await run(['-C', repoDir, 'worktree', 'remove', '--force', target])
    if (r.ok) return { removed: true, method: 'git' }
    if (fs.existsSync(target)) {
      try { fs.rmSync(target, { recursive: true, force: true }) } catch { /* best-effort */ }
    }
    return { removed: true, method: 'rm' }
  }

  const pruneWorktrees = async (repoDir) => {
    const r = await run(['-C', repoDir, 'worktree', 'prune'])
    return { pruned: r.ok }
  }

  // Parse `worktree list --porcelain` into { path, head, branch, detached }.
  const listWorktrees = async (repoDir) => {
    const r = await run(['-C', repoDir, 'worktree', 'list', '--porcelain'])
    if (!r.ok) return []
    const entries = []
    let cur = null
    for (const line of r.stdout.split('\n')) {
      if (line.startsWith('worktree ')) { cur = { path: line.slice('worktree '.length).trim(), head: null, branch: null, detached: false }; entries.push(cur) }
      else if (cur && line.startsWith('HEAD ')) cur.head = line.slice('HEAD '.length).trim()
      else if (cur && line.startsWith('branch ')) cur.branch = line.slice('branch '.length).trim()
      else if (cur && line.trim() === 'detached') cur.detached = true
    }
    return entries
  }

  return {
    // Branch setup and review both run Git on the host in the worker's folder.
    requiresHostGit: true,
    now,
    identity,
    configDir,
    orchestrationWorktreesRoot,
    runWorktreesDir,
    integrationWorktreePath,
    captureHead,
    createBranch,
    branchExists,
    deleteBranch,
    computeCappedDiff,
    isDirty,
    autoCommit,
    createIntegrationWorktree,
    mergeNoFf,
    abortMerge,
    removeWorktree,
    pruneWorktrees,
    listWorktrees,
  }
}
