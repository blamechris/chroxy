import { isolatedGitError } from '../session-isolation.js'
/**
 * Git operations for the WsServer file-ops surface: status, branches, stage,
 * unstage, commit, create PR.
 *
 * #7292 — WIRE CONTRACT for `git_status_result` paths (`staged[].path`,
 * `unstaged[].path`, `untracked[]`, and the renamed-entry `oldPath` field):
 * every path is relative to the SESSION CWD, '/'-separated on every platform,
 * and never quoted/escaped. This is the same base `git_stage`/`git_unstage`
 * already resolve `file` against (`resolve(cwdReal, file)` below), so a path
 * a client reads off a status entry can be sent straight back on `git_stage`/
 * `git_unstage` without any client-side translation.
 *
 * `git status --porcelain` itself emits paths relative to the REPO ROOT
 * (unconditionally — even when run from a subdirectory) and, without `-z`,
 * C-quotes/octal-escapes paths containing spaces or non-ASCII bytes. Both are
 * rebased/decoded server-side before anything reaches the wire; see
 * `toCwdRelativeGitPath` and the `-z`/NUL-delimited parsing in `gitStatus`
 * below. A path outside the session cwd (e.g. a repo-root file, viewed from a
 * subdirectory session) is reported with a leading `..`, and `gitStage`/
 * `gitUnstage` correctly refuse it via the existing containment check — git
 * ops are confined to the session cwd by design, independent of this fix.
 *
 * #9156 — a path whose REAL path leaves the session folder (a symlink inside it
 * pointing out) cannot be told from its text. An entry carries `outsideCwd: true`
 * (an untracked path is listed in `untrackedOutsideCwd`) exactly when `gitStage`/
 * `gitUnstage` would refuse it, because the flag is computed by the same check
 * (`checkStagePath`). A path that cannot be resolved is refused by stage, so it is
 * flagged too. Both fields are omitted when nothing is outside.
 *
 * A RENAMED entry additionally carries `oldPath` (the pre-rename path, same
 * base/encoding): git records a rename as two independent index operations
 * (remove the source, add the destination), so a pathspec naming only the
 * destination leaves the source's staged change behind. A client that
 * stages/unstages a renamed entry should send both `path` and `oldPath`.
 *
 * `oldPath` is RENAME-ONLY (#8183 review) — a COPIED entry never carries it,
 * even though git reports a copy's source the same way on the wire (porcelain
 * `-z` format). A copy's source is NOT removed; the two index entries are
 * independent, so folding the source into a stage/unstage of the destination
 * would touch the source's own, unrelated changes. `oldPath` is therefore
 * attached per COLUMN (staged only when that entry's own code is 'R', never
 * 'C'; unstaged likewise) — an "RM" record (a staged rename whose destination
 * is further modified, unstaged, in the worktree) must not leak `oldPath`
 * onto the plain 'modified' unstaged half either.
 */
import { normalize, resolve, join, relative, sep, isAbsolute } from 'path'
import { stillAuthorized } from '../connection-authority.js'
import { writeFile, rm, realpath } from 'fs/promises'
import { createPrivateGitTempDir, verifyPrivateGitDir } from '../git-private-dir.js'
import { GIT } from '../git.js'
import { sessionGitConfigArgs, assertSessionGitConfig, gitConfigEnv, execFileWithGitConfig as execFileAsync } from '../git-hardening.js'
import { clientSafeError, validateGitPath, unresolvablePathError, fileOpErrorMessage } from './common.js'
import { validateCwdAllowed } from '../handler-utils.js'
import { truncateForLog } from './reader.js'
import { redactAbsolutePaths } from '../session-pr-status.js'
import { isPathWithin } from '../utils/path-containment.js'
import { createLogger } from '../logger.js'
import { configPath } from '../config-dir.js'

const log = createLogger('ws')


// #9156 — how many status paths are containment-checked at once.
const STATUS_CHECK_CONCURRENCY = 16

// #7281 — git REFUSES `--literal-pathspecs` when the environment also selects another
// global pathspec mode: with GIT_GLOB_PATHSPECS=1 or GIT_ICASE_PATHSPECS=1 inherited from
// the daemon's environment, every stage/unstage dies with `fatal: global 'literal'
// pathspec setting is incompatible with all other global pathspec settings` (measured,
// git 2.54.0). GIT_NOGLOB_PATHSPECS happens to be tolerated today; it is dropped anyway
// rather than depending on that. The daemon inherits the user's shell environment, so
// these are theirs to set and not ours to assume absent — drop the family for our own
// invocations and let the flag decide pathspec semantics by itself.
const PATHSPEC_ENV_VARS = [
  'GIT_LITERAL_PATHSPECS',
  'GIT_GLOB_PATHSPECS',
  'GIT_NOGLOB_PATHSPECS',
  'GIT_ICASE_PATHSPECS',
]

function gitEnvWithoutPathspecModes() {
  const env = { ...process.env }
  for (const key of PATHSPEC_ENV_VARS) delete env[key]
  return env
}

// #6876 — result sender for the git_create_pr flow. Every field is always
// present (present-and-nullable) so the wire payload satisfies
// ServerGitCreatePrResultSchema on every path. #6938 — `existingUrl` is a
// structured (non-null) field only on the "PR already exists" error path, so
// the dashboard can render it as a clickable link instead of parsing it back
// out of the `error` string.
function prResult({ url = null, number = null, branch = null, base = null, error = null, existingUrl = null } = {}) {
  return { type: 'git_create_pr_result', url, number, branch, base, error, existingUrl }
}

/** Extract the first `.../pull/<n>` URL from gh output (stdout or stderr). */
function extractPrUrl(text) {
  if (!text) return null
  const m = String(text).match(/https?:\/\/\S*\/pull\/\d+/)
  return m ? m[0] : null
}

/** Parse the numeric PR id out of a `.../pull/<n>` URL. */
function extractPrNumber(url) {
  if (!url) return null
  const m = String(url).match(/\/pull\/(\d+)/)
  return m ? Number(m[1]) : null
}

/**
 * Resolve the repo's default (base) branch from `origin/HEAD`. Returns '' when
 * it can't be determined, in which case the caller omits `--base` and lets `gh`
 * pick the repo default via the API.
 */
async function resolveDefaultBase(execImpl, cwdReal, gitArgs) {
  try {
    const { stdout } = await execImpl(GIT, [...gitArgs, 'rev-parse', '--abbrev-ref', 'origin/HEAD'], { cwd: cwdReal, timeout: 5000 })
    const ref = (stdout || '').trim() // e.g. "origin/main"
    if (ref && ref !== 'origin/HEAD') {
      return ref.startsWith('origin/') ? ref.slice('origin/'.length) : ref
    }
  } catch {
    // origin/HEAD not set (fresh clone / no default) — fall through to gh's default.
  }
  return ''
}

const MAX_REASON_CHARS = 500
const ACTIONABLE_LINE = /^(remote:\s*)?(error|fatal|hint):/i
// Git's own transfer progress, which a remote can echo ahead of the reason.
const REMOTE_PROGRESS = /^remote:\s*(Resolving deltas|Counting objects|Compressing objects|Enumerating objects|Total \d)/i
const REMOTE_WITH_CONTENT = /^remote:\s*\S/i
const REF_REJECTED = /^\s*! \[/

/**
 * #8996 — the line of a git/gh failure that says WHY. Git prints the push
 * target (`To <url>`) before the rejection and ends with the generic
 * `error: failed to push some refs`, so neither end is the reason. In order:
 * the first `remote: <text>` line that is not transfer progress (a server
 * hook's own words), then a `! [rejected]` ref line, then an
 * `error:`/`fatal:`/`hint:` line, else the first line that is not `To ...`.
 * Capped so a chatty hook cannot flood the reply.
 */
function firstLine(text) {
  const lines = String(text || '').split('\n').map(s => s.trim()).filter(Boolean)
  const line = lines.find(l => REMOTE_WITH_CONTENT.test(l) && !REMOTE_PROGRESS.test(l)) ||
    lines.find(l => REF_REJECTED.test(l)) ||
    lines.find(l => ACTIONABLE_LINE.test(l)) ||
    lines.find(l => !/^To\s/.test(l)) || ''
  return line
}

/** Redact (shared redactor) then cap, so a cap never cuts a path mid-token. */
function clientLine(line) {
  return redactAbsolutePaths(line).slice(0, MAX_REASON_CHARS)
}

/**
 * #8996 — the client text for a git/gh failure. An `execFile` error's `message`
 * is `Command failed: <binary> <argv…>` plus stderr, so it is never used. The
 * actionable reason is the first line of the process's own stderr (a hook's
 * rejection, a missing upstream), or of stdout (`nothing to commit` goes
 * there), with every absolute path reduced to its basename by the shared
 * `redactAbsolutePaths`. With no process output the reason falls back to the
 * code-keyed `fileOpErrorMessage` text.
 */
function gitFailureReason(err, fallback) {
  const line = firstLine(err && err.stderr) || firstLine(err && err.stdout)
  return line ? clientLine(line) : fileOpErrorMessage(err, fallback)
}

/** Map a `git push` failure to an operator-actionable message. */
function mapPushError(err) {
  if (err && err.code === 'ENOENT') return 'git is not available on the daemon host'
  const stderr = String((err && err.stderr) || '')
  const lower = stderr.toLowerCase()
  if (/does not appear to be a git repository|no configured push destination|no such remote|no remote/.test(lower)) {
    return 'Cannot push — no `origin` remote is configured for this repository'
  }
  if (/permission denied|authentication failed|could not read|access rights|403|denied to|fatal: could not read/.test(lower)) {
    return 'Cannot push — the daemon is not authorized to push to origin (check its git credentials)'
  }
  const line = firstLine(stderr)
  return line ? `Failed to push branch: ${clientLine(line)}` : 'Failed to push the current branch to origin'
}

/**
 * Map a `gh pr create` failure to an operator-actionable message.
 *
 * Returns `{ message, existingUrl }` — `existingUrl` is the pre-existing PR's
 * `/pull/<n>` URL (non-null) only on the "PR already exists" path, so the
 * caller can surface it as a structured field on `git_create_pr_result`
 * (#6938) rather than the dashboard having to regex it back out of `message`.
 */
function mapGhCreateError(err) {
  if (err && err.code === 'ENOENT') {
    return {
      message: 'GitHub CLI (gh) is not installed on the daemon host — install it from https://cli.github.com to open PRs from Chroxy',
      existingUrl: null,
    }
  }
  const stderr = String((err && err.stderr) || '')
  const lower = stderr.toLowerCase()
  if (/already exists|a pull request for branch/.test(lower)) {
    // gh sometimes writes the existing-PR URL to stdout rather than stderr —
    // parse both streams (and the error message) the same way the success
    // path does, so the URL isn't missed depending on which stream gh used.
    const existing = extractPrUrl(err && err.stdout) || extractPrUrl(stderr)
    return {
      message: existing
        ? `A pull request already exists for this branch: ${existing}`
        : 'A pull request already exists for this branch',
      existingUrl: existing,
    }
  }
  if (/gh auth login|not logged in|authentication required|no credentials|requires authentication|http 401|gh auth status/.test(lower)) {
    return {
      message: 'GitHub CLI is not authenticated — run `gh auth login` on the daemon host to enable PR creation',
      existingUrl: null,
    }
  }
  if (/no git remotes found|not a git repository|does not appear to be a git repository|could not determine base repo/.test(lower)) {
    return { message: 'No GitHub remote is configured for this repository', existingUrl: null }
  }
  const line = firstLine(stderr)
  return { message: line ? clientLine(line) : fileOpErrorMessage(err, 'Failed to create pull request'), existingUrl: null }
}

/**
 * #7281 — turn a VALIDATED absolute path into the pathspec git will actually receive.
 *
 * `git add` / `git reset` take PATHSPECS, not paths, and a pathspec has its own magic
 * syntax — so the string the client sent and the path we validated are not written in
 * the same language. `:/` resolves, as a filesystem path, to a harmless `<cwd>/:` that
 * passes containment; to git it means "from the repo root", staging the ENTIRE
 * repository, including files outside the session cwd and outside the workspace root.
 * The server reported `error: null` while doing it.
 *
 * Two changes close it, and only together:
 *
 *  - `--literal-pathspecs` on the git invocation, which disables all pathspec magic and
 *    glob expansion. This is the load-bearing half: re-deriving the path is NOT
 *    sufficient on its own, because `relative()` leaves a payload such as
 *    `:/etc/shadow` byte-identical.
 *  - handing git the path we validated instead of the raw client string, so that what
 *    is checked is what is executed.
 *
 * Prefers `absPath` (lexically resolved) over the validator's `realPath`
 * (symlink-resolved): for a symlink INSIDE the cwd, `realPath` names its TARGET, so
 * staging that would record a different object than the one the client asked for.
 *
 * `absPath` is used only when it is lexically inside the cwd, because it is not
 * always. validatePathWithinCwd decides containment on `realPath`, so it says yes to
 * a path that merely REACHES the cwd through a symlink or an aliased prefix —
 * including the entirely ordinary macOS case where the session cwd resolves to
 * `/private/var/...` while the client names the same file under `/var/...`.
 * `relative()` then yields a '..' chain pointing out of the cwd, which git refuses
 * under --literal-pathspecs; and for a symlink ABOVE the cwd it would name a file
 * outside it. Falling back to `realPath` — which containment has already proved is
 * inside — gives this function an invariant worth stating plainly: it never returns
 * a pathspec that leaves the cwd.
 *
 * Containment is still decided by validatePathWithinCwd. The isPathWithin call here
 * is that same root-aware predicate (#7273), not a second implementation of the rule.
 *
 * @param {string} cwdReal - resolved session cwd; the git process's cwd
 * @param {string} absPath - the absolute path that validatePathWithinCwd approved
 * @param {string} realPath - that path with every symlink resolved, from the validator
 * @returns {string|null} a cwd-relative, '/'-separated, magic-free pathspec, or null
 *   when neither form stays inside the cwd (the caller then rejects)
 */
function toLiteralPathspec(cwdReal, absPath, realPath) {
  const lexicallyInside = isPathWithin(absPath, cwdReal)
  const rel = lexicallyInside ? relative(cwdReal, absPath) : relative(cwdReal, realPath)
  if (rel === '') {
    // The path denotes the cwd DIRECTORY itself, and the two ways of getting here mean
    // opposite things:
    //  - lexically inside: the client literally named the cwd ('.', './'). git rejects an
    //    empty pathspec, and '.' is how "everything in the cwd" is spelled — which is
    //    exactly what was asked for.
    //  - via the realPath fallback: the client named something OUTSIDE the cwd that
    //    RESOLVES to it (a symlink pointing at the cwd). Answering '.' there turns a
    //    one-path request into a whole-cwd stage, touching files the client never named,
    //    and replies `error: null` — the same false-success class this change exists to
    //    remove. Reject instead.
    return lexicallyInside ? '.' : null
  }
  // Defensive: `valid === true` already means realPath is inside, so this is
  // unreachable today. It stays because a pathspec that leaves the cwd must never
  // reach git, and a future caller that stops checking `valid` should fail closed
  // rather than silently widen.
  if (!isPathWithin(resolve(cwdReal, rel), cwdReal)) return null
  // git pathspecs are '/'-separated on every platform. relative() yields backslashes
  // on Windows, which git would not match against its own '/'-separated index.
  return sep === '\\' ? rel.split(sep).join('/') : rel
}

/**
 * #8016 — the in-project reason git_stage / git_unstage send when resolving
 * `file` failed with one of these codes. Any other code, or a path outside the
 * project, gets the usual "Access denied: path outside project directory".
 * @param {string} file - the client's path, echoed as the denial already does
 * @returns {Record<string, string>}
 */
function gitUnresolvableReasons(file) {
  return {
    EACCES: `Permission denied — ${file}`,
    EPERM: `Permission denied — ${file}`,
    ENOTDIR: `Not a directory — ${file}`,
  }
}

/**
 * #7292 — rebase a `git status` path from REPO-ROOT-relative (what git always
 * emits, even when invoked from a subdirectory) to SESSION-CWD-relative (the
 * base `gitStage`/`gitUnstage` already resolve(cwdReal, file) against, and the
 * same convention `listFiles` uses on the wire, #7282).
 *
 * At the repo root the two bases coincide and this is a no-op (`rel` is the
 * path unchanged). From a subdirectory, a repo-root file legitimately resolves
 * OUTSIDE the session cwd — the result then carries a leading '..', which
 * `gitStage`/`gitUnstage` correctly reject via the existing containment check
 * (git ops are confined to the session cwd by design); that is a pre-existing
 * invariant, not a regression this function introduces.
 *
 * @param {string} repoRoot - absolute repo root (`git rev-parse --show-toplevel`)
 * @param {string} cwdReal - resolved session cwd
 * @param {string} repoRelativePath - '/'-separated path as git emitted it
 * @returns {string} '/'-separated path relative to `cwdReal`
 */
function toCwdRelativeGitPath(repoRoot, cwdReal, repoRelativePath) {
  const abs = join(repoRoot, repoRelativePath)
  const rel = relative(cwdReal, abs)
  // git (and the wire contract, #7282) always uses '/'; relative() yields
  // backslashes on Windows.
  const posixRel = sep === '\\' ? rel.split(sep).join('/') : rel
  // #8183 review (S2) — `relative()` strips a trailing slash. git reports an
  // entirely-untracked DIRECTORY as e.g. "newdir/" (never expanding into its
  // contents); restore the slash so it stays distinguishable on the wire
  // from an untracked FILE of the same name. Not restored onto an empty
  // result — `/` alone would be a worse signal than the caller's own
  // degenerate-path handling (see isDegenerateUntrackedPath below).
  return repoRelativePath.endsWith('/') && posixRel !== '' ? `${posixRel}/` : posixRel
}

/**
 * #8183 review (S2) — an untracked entry whose rebased path is empty (the
 * untracked directory IS the session cwd) or made ENTIRELY of '..' segments
 * (the untracked directory is an ancestor of the session cwd) names nothing
 * a client can act on — `gitStage` already refuses an empty pathspec and
 * refuses anything outside the cwd, so these can only ever surface as a
 * confusing, inert row (a blank name, or a bare ".."). Dropped rather than
 * sent, rather than relying on every client to independently special-case
 * them.
 * @param {string} untrackedPath - cwd-relative, possibly trailing-slashed
 * @returns {boolean}
 */
function isDegenerateUntrackedPath(untrackedPath) {
  const trimmed = untrackedPath.endsWith('/') ? untrackedPath.slice(0, -1) : untrackedPath
  if (trimmed === '') return true
  return trimmed.split('/').every(seg => seg === '..')
}

/**
 * Git operations: status, branches, stage, unstage, commit, create PR.
 *
 * @param {Function} sendFn - (ws, message) => void
 * @param {Function} resolveSessionCwd - shared CWD resolver
 * @param {Function} validatePathWithinCwd - shared path validator
 * @param {object|Function|string} [config] - Cwd policy, getter, or { getConfig, defaultRoot };
 *   a legacy root string keeps root-only authorization
 * @param {Function} [execImpl] - injectable promisified execFile seam (defaults to the real one; the
 *   git_create_pr tests inject a mock so no real branch is pushed or PR opened)
 * @returns {Object} git operation methods
 */
export function createGitOps(sendFn, resolveSessionCwd, validatePathWithinCwd, config, execImpl = execFileAsync) {
  const legacyRoot = typeof config === 'string'
  const defaultRoot = legacyRoot ? config : config?.defaultRoot
  const getConfig = typeof config === 'function'
    ? config
    : config?.getConfig || (() => config)

  async function resolveGitConfig(cwd, transport = false) {
    try {
      const gitConfig = await sessionGitConfigArgs(cwd, { execImpl })
      assertSessionGitConfig(gitConfig, { transport })
      return gitConfig
    } catch (err) { throw clientSafeError(err.message) }
  }

  async function authorizeGitCwd(cwd, policy, worktreeRoot) {
    if (!legacyRoot && validateCwdAllowed(cwd, policy) === null) return
    // Worktree roots come only from the session entry validated by SessionManager.
    // Resolve them afresh: the shared cwd cache must not authorize a stale target.
    if (typeof worktreeRoot === 'string' && isAbsolute(worktreeRoot)) {
      try {
        const [cwdReal, worktreeReal, worktreesReal] = await Promise.all([
          realpath(cwd), realpath(worktreeRoot), realpath(configPath('worktrees')),
        ])
        if (worktreeReal !== worktreesReal && isPathWithin(worktreeReal, worktreesReal) && isPathWithin(cwdReal, worktreeReal)) return
      } catch {
        // Missing or unreadable worktree roots grant no additional authority.
      }
    }
    // Sessions within the daemon's default cwd remain allowed even when the
    // creation policy excludes them, including sessions that inherited that cwd.
    if (defaultRoot) return validateGitPath(cwd, defaultRoot)
    throw clientSafeError('Access denied: session directory is not allowed by workspace policy', { code: 'EACCES' })
  }

  async function resolveGitCwd(sessionCwd, worktreeRoot) {
    const policy = getConfig()
    await authorizeGitCwd(sessionCwd, policy, worktreeRoot)
    const cwdReal = await resolveSessionCwd(sessionCwd)
    // The shared resolver caches realpaths. Authorize the actual execution cwd
    // too, in case a symlink or the workspace settings changed since caching.
    if (cwdReal !== sessionCwd) await authorizeGitCwd(cwdReal, policy, worktreeRoot)
    return cwdReal
  }

  /**
   * The ONE stage/unstage containment check (#7281, #8016, #9156): resolve `file`
   * against the session cwd, validate it, and derive the pathspec git receives.
   * `gitStage`, `gitUnstage` and the `outsideCwd` flag on `gitStatus` all call
   * this, so a row is flagged exactly when staging it would be refused.
   *
   * @returns {Promise<{ absPath: string, pathspec: string|null, unresolvable: Error|null }>}
   *   `unresolvable` is the error from resolving the path (refused); otherwise a
   *   null `pathspec` means the path is outside the session directory (refused).
   */
  async function checkStagePath(file, sessionCwd, cwdReal) {
    const absPath = normalize(resolve(cwdReal, file))
    let validation
    try {
      validation = await validatePathWithinCwd(absPath, sessionCwd)
    } catch (err) {
      return { absPath, pathspec: null, unresolvable: err }
    }
    const { valid, realPath } = validation
    const pathspec = valid ? toLiteralPathspec(cwdReal, absPath, realPath) : null
    return { absPath, pathspec, unresolvable: null }
  }

  /**
   * #9156 — the paths in `paths` that `gitStage` would refuse, i.e. whose real
   * path leaves the session folder (a symlink inside it pointing out) or that
   * cannot be resolved at all. Each distinct path is checked once per call, a
   * bounded number at a time so a large status neither stalls the event loop
   * nor opens thousands of file handles at once.
   * @returns {Promise<Set<string>>}
   */
  async function findUnstageablePaths(paths, sessionCwd, cwdReal) {
    const distinct = [...new Set(paths)]
    const refused = new Set()
    let next = 0
    const worker = async () => {
      while (next < distinct.length) {
        const file = distinct[next++]
        let stageable = false
        try {
          const { pathspec, unresolvable } = await checkStagePath(file, sessionCwd, cwdReal)
          stageable = !unresolvable && pathspec !== null
        } catch {
          stageable = false
        }
        if (!stageable) refused.add(file)
      }
    }
    await Promise.all(Array.from({ length: Math.min(STATUS_CHECK_CONCURRENCY, distinct.length) }, worker))
    return refused
  }

  /**
   * Get git status (branch, staged, unstaged, untracked) for a session CWD.
   *
   * `confineToCwd` (a session-scoped connection) limits the answer to paths at
   * or beneath the session's own directory; without it paths outside are
   * reported relative to the session directory (`../x`).
   */
  async function gitStatus(ws, sessionCwd, { confineToCwd = false, worktreeRoot, isolated = false } = {}) {
    if (!sessionCwd || isolated) {
      sendFn(ws, {
        type: 'git_status_result',
        branch: null,
        staged: [],
        unstaged: [],
        untracked: [],
        error: isolated ? isolatedGitError(sessionCwd) : 'Git status is not available in this mode',
      })
      return
    }

    try {
      const cwdReal = await resolveGitCwd(sessionCwd, worktreeRoot)
      const gitConfig = await resolveGitConfig(cwdReal)
      const gitArgs = gitConfig.args

      // Get current branch
      let branch = null
      try {
        const { stdout } = await execImpl(GIT, [...gitArgs, 'rev-parse', '--abbrev-ref', 'HEAD'], {
          cwd: cwdReal,
          timeout: 5000,
        })
        const ref = stdout.trim()
        // In detached HEAD state, git prints literal "HEAD" with exit code 0
        branch = ref === 'HEAD' ? null : ref
      } catch {
        // Not a git repo
      }

      // #7292 — `git status --porcelain` paths are REPO-ROOT-relative even
      // when invoked from a subdirectory (measured, git 2.54.0), while
      // gitStage/gitUnstage resolve whatever they're given against the
      // SESSION CWD. Rebasing every path below needs the repo root; falling
      // back to `cwdReal` on failure makes toCwdRelativeGitPath a no-op
      // rather than crashing — the git status call right below will hit the
      // same "not a git repo" failure and the outer catch sends the error
      // response, so this fallback is not expected to be reachable in
      // practice.
      let repoRoot = cwdReal
      try {
        const { stdout } = await execImpl(GIT, [...gitArgs, 'rev-parse', '--show-toplevel'], {
          cwd: cwdReal,
          timeout: 5000,
        })
        // #8183 review (S6) — `.trim()` would also strip a trailing space
        // that is genuinely part of the repo root's directory name (a rare
        // but real macOS/Linux path); only the ONE trailing newline exec
        // output always carries is stripped here.
        const top = stdout.replace(/\r?\n$/, '')
        if (top) repoRoot = top
      } catch {
        // Not a git repo — handled by the git status call below.
      }

      // #7292 — `-z` (NUL-delimited, no per-line quoting) replaces the default
      // `--porcelain=v1` framing for two reasons:
      //  - it disables the C-quoting/octal-escaping git applies to paths with
      //    spaces or non-ASCII bytes — the client received the literal quotes
      //    and octal escapes and could never stage the file back;
      //  - a rename/copy is reported as two separate NUL-terminated fields
      //    (destination, then source) instead of an ambiguous
      //    `<path> -> <path>` text join, which a path containing the literal
      //    substring ' -> ' would mis-split.
      const { stdout: statusOutput } = await execImpl(GIT, [...gitArgs, 'status', '--porcelain=v1', '-z', ...(confineToCwd ? ['--', '.'] : [])], {
        cwd: cwdReal,
        maxBuffer: 1024 * 1024,
        timeout: 10000,
      })

      const staged = []
      const unstaged = []
      const untracked = []

      const STATUS_MAP = {
        'M': 'modified',
        'A': 'added',
        'D': 'deleted',
        'R': 'renamed',
        'C': 'copied',
      }

      // NUL-delimited records (a trailing NUL leaves one empty string at the
      // end of the split, which the loop below skips).
      const fields = statusOutput.split('\0')
      for (let i = 0; i < fields.length; i++) {
        const record = fields[i]
        if (record === '') continue
        const x = record[0] // index/staged status
        const y = record[1] // working tree status
        const repoRelPath = record.slice(3)

        // Rename/copy: the NEXT NUL-terminated field is the pre-rename/copy
        // (source) path — consume it here so it isn't mistaken for its own
        // status record on the next loop iteration. #8183 review — this is
        // triggered by EITHER column independently (a STAGED rename/copy,
        // x='R'/'C', or a WORKTREE-side one, y='R'/'C' — e.g. after a plain
        // filesystem rename followed by `git add -N`) and by a COPY exactly
        // like a rename (measured: `-c status.renames=copies` emits the copy
        // source as the same kind of extra field); git only ever appends ONE
        // extra field per record regardless of which column (or both, as in
        // a combined "RM"/"RC" record) triggered it.
        let oldPath = null
        if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
          i += 1
          const repoRelOldPath = fields[i]
          if (repoRelOldPath !== undefined) {
            oldPath = toCwdRelativeGitPath(repoRoot, cwdReal, repoRelOldPath)
          }
        }

        const filePath = toCwdRelativeGitPath(repoRoot, cwdReal, repoRelPath)

        if (x === '?' && y === '?') {
          // #8183 review (S2) — an entirely-untracked directory that IS the
          // session cwd, or an ancestor of it, rebases to '' or a bare '..'
          // chain: nothing a client could usefully show or act on.
          if (!isDegenerateUntrackedPath(filePath)) untracked.push(filePath)
        } else {
          if (x !== ' ' && x !== '?') {
            const entry = { path: filePath, status: STATUS_MAP[x] || 'unknown' }
            // #7292 — carry the pre-rename path so a client can ask
            // gitUnstage/gitStage to move both halves together: a pathspec
            // naming only the destination leaves the source's staged change
            // behind (git records a rename as two independent index
            // entries — removal of the source, addition of the
            // destination — not as one atomic operation).
            //
            // #8183 review — RENAME-ONLY, and only when THIS half (x) is
            // itself the rename: a copy's source is NOT removed (both index
            // entries stand independently), so folding it in would stage or
            // unstage the source's own, unrelated changes — measured: a
            // staged copy alongside the source's own independent staged edit
            // produces "C  dest|src|" then a separate "M  src" record, and
            // the source must stay untouched by an action on the copy. An
            // "RM" record (staged rename, destination further modified in
            // the worktree) must also not leak oldPath onto the plain
            // 'modified' unstaged half.
            if (x === 'R' && oldPath !== null) entry.oldPath = oldPath
            staged.push(entry)
          }
          if (y !== ' ' && y !== '?') {
            const entry = { path: filePath, status: STATUS_MAP[y] || 'unknown' }
            if (y === 'R' && oldPath !== null) entry.oldPath = oldPath
            unstaged.push(entry)
          }
        }
      }

      // A path that rebases to `..` or beneath it is outside the session directory.
      // git was already asked only for paths here; this does not rely on that.
      const inside = (entry) => {
        const path = typeof entry === 'string' ? entry : entry.path
        const old = typeof entry === 'string' ? null : entry.oldPath
        return [path, old].every((p) => p == null || !(p === '..' || p.startsWith('../') || isAbsolute(p)))
      }
      const sentStaged = confineToCwd ? staged.filter(inside) : staged
      const sentUnstaged = confineToCwd ? unstaged.filter(inside) : unstaged
      const sentUntracked = confineToCwd ? untracked.filter(inside) : untracked

      // #9156 — flag rows whose REAL path leaves the session folder (a symlink
      // inside it pointing out): a client cannot tell from the path text, and
      // staging such a row is refused. Same check gitStage/gitUnstage run.
      const refused = await findUnstageablePaths(
        [
          ...sentStaged.flatMap((e) => [e.path, ...(e.oldPath ? [e.oldPath] : [])]),
          ...sentUnstaged.flatMap((e) => [e.path, ...(e.oldPath ? [e.oldPath] : [])]),
          ...sentUntracked,
        ],
        sessionCwd,
        cwdReal,
      )
      const flag = (entry) => (refused.has(entry.path) || (entry.oldPath != null && refused.has(entry.oldPath))
        ? { ...entry, outsideCwd: true }
        : entry)
      const outsideUntracked = sentUntracked.filter((p) => refused.has(p))
      sendFn(ws, {
        type: 'git_status_result',
        branch,
        staged: sentStaged.map(flag),
        unstaged: sentUnstaged.map(flag),
        untracked: sentUntracked,
        ...(outsideUntracked.length > 0 ? { untrackedOutsideCwd: outsideUntracked } : {}),
        error: null,
      })
    } catch (err) {
      log.error(`git_status failed: ${truncateForLog(err.message)}`)
      sendFn(ws, {
        type: 'git_status_result',
        branch: null,
        staged: [],
        unstaged: [],
        untracked: [],
        error: fileOpErrorMessage(err, 'Failed to get git status'),
      })
    }
  }

  /**
   * List git branches (local + remote) with current branch marked.
   *
   * `confineToCwd` (a session-scoped connection) reports only the branch the
   * session's own checkout is on: the rest of the list describes the repository
   * and the other worktrees and sessions that use it.
   */
  async function gitBranches(ws, sessionCwd, { confineToCwd = false, worktreeRoot, isolated = false } = {}) {
    if (!sessionCwd || isolated) {
      sendFn(ws, {
        type: 'git_branches_result',
        branches: [],
        currentBranch: null,
        error: isolated ? isolatedGitError(sessionCwd) : 'Git branches is not available in this mode',
      })
      return
    }

    try {
      const cwdReal = await resolveGitCwd(sessionCwd, worktreeRoot)
      const gitConfig = await resolveGitConfig(cwdReal)
      const gitArgs = gitConfig.args

      // Get all branches
      const { stdout } = await execImpl(GIT, [...gitArgs, 'branch', '-a', '--no-color'], {
        cwd: cwdReal,
        maxBuffer: 512 * 1024,
        timeout: 5000,
      })

      let currentBranch = null
      const branches = []

      for (const line of stdout.split('\n')) {
        const trimmed = line.trim()
        if (!trimmed) continue

        const isCurrent = line.startsWith('* ')
        const name = trimmed.replace(/^\*\s+/, '')

        // Skip HEAD pointer lines like "remotes/origin/HEAD -> origin/main"
        if (name.includes(' -> ')) continue

        const isRemote = name.startsWith('remotes/')
        const displayName = isRemote ? name.replace(/^remotes\//, '') : name

        if (isCurrent) currentBranch = displayName

        branches.push({
          name: displayName,
          isCurrent,
          isRemote,
        })
      }

      sendFn(ws, {
        type: 'git_branches_result',
        branches: confineToCwd ? branches.filter((b) => b.isCurrent) : branches,
        currentBranch,
        error: null,
      })
    } catch (err) {
      log.error(`git_branches failed: ${truncateForLog(err.message)}`)
      sendFn(ws, {
        type: 'git_branches_result',
        branches: [],
        currentBranch: null,
        error: fileOpErrorMessage(err, 'Failed to list branches'),
      })
    }
  }

  /** Stage specified files via git add */
  async function gitStage(ws, files, sessionCwd, isAuthorized, { worktreeRoot, isolated = false } = {}) {
    if (!sessionCwd || isolated) {
      sendFn(ws, { type: 'git_stage_result', error: isolated ? isolatedGitError(sessionCwd) : 'Git staging is not available in this mode' })
      return
    }

    if (!Array.isArray(files) || files.length === 0) {
      sendFn(ws, { type: 'git_stage_result', error: 'No files specified to stage' })
      return
    }

    try {
      const cwdReal = await resolveGitCwd(sessionCwd, worktreeRoot)
      const gitConfig = await resolveGitConfig(cwdReal)
      const gitArgs = gitConfig.args
      // Validate each file path is within session CWD (prevents path traversal)
      const validatedFiles = []
      for (const file of files) {
        // An empty pathspec is never meaningful, and would otherwise resolve to the
        // cwd itself and widen to '.' below. git rejects it today; keep that outcome
        // with a clearer message. (#7281)
        if (typeof file !== 'string' || file === '') {
          sendFn(ws, { type: 'git_stage_result', error: `Invalid file path: ${typeof file !== 'string' ? 'not a string' : 'empty'}` })
          return
        }
        const denial = `Access denied: path outside project directory — ${file}`
        const { absPath, pathspec, unresolvable } = await checkStagePath(file, sessionCwd, cwdReal)
        if (unresolvable) {
          // #8016 — a failure resolving the path used to reach the catch below
          // and send Node's raw message (server path included), even for a
          // path outside the project. Outside is the denial; inside, a reason.
          sendFn(ws, {
            type: 'git_stage_result',
            error: await unresolvablePathError(unresolvable, absPath, cwdReal, gitUnresolvableReasons(file), denial),
          })
          return
        }
        if (pathspec === null) {
          sendFn(ws, { type: 'git_stage_result', error: denial })
          return
        }
        // #7281 — what git receives is the path we validated, not the client's string.
        validatedFiles.push(pathspec)
      }
      if (!stillAuthorized(isAuthorized)) return
      await execImpl(GIT, [...gitArgs, '--literal-pathspecs', 'add', '--', ...validatedFiles], {
        cwd: cwdReal,
        timeout: 10000,
        env: gitEnvWithoutPathspecModes(),
      })
      sendFn(ws, { type: 'git_stage_result', error: null })
    } catch (err) {
      log.error(`git_stage failed: ${truncateForLog(err.message)}`)
      sendFn(ws, { type: 'git_stage_result', error: fileOpErrorMessage(err, 'Failed to stage files') })
    }
  }

  /** Unstage specified files via git reset HEAD */
  async function gitUnstage(ws, files, sessionCwd, isAuthorized, { worktreeRoot, isolated = false } = {}) {
    if (!sessionCwd || isolated) {
      sendFn(ws, { type: 'git_unstage_result', error: isolated ? isolatedGitError(sessionCwd) : 'Git unstaging is not available in this mode' })
      return
    }

    if (!Array.isArray(files) || files.length === 0) {
      sendFn(ws, { type: 'git_unstage_result', error: 'No files specified to unstage' })
      return
    }

    try {
      const cwdReal = await resolveGitCwd(sessionCwd, worktreeRoot)
      const gitConfig = await resolveGitConfig(cwdReal)
      const gitArgs = gitConfig.args
      // Validate each file path is within session CWD (prevents path traversal)
      const validatedFiles = []
      for (const file of files) {
        // An empty pathspec is never meaningful, and would otherwise resolve to the
        // cwd itself and widen to '.' below. git rejects it today; keep that outcome
        // with a clearer message. (#7281)
        if (typeof file !== 'string' || file === '') {
          sendFn(ws, { type: 'git_unstage_result', error: `Invalid file path: ${typeof file !== 'string' ? 'not a string' : 'empty'}` })
          return
        }
        const denial = `Access denied: path outside project directory — ${file}`
        const { absPath, pathspec, unresolvable } = await checkStagePath(file, sessionCwd, cwdReal)
        if (unresolvable) {
          // #8016 — a failure resolving the path used to reach the catch below
          // and send Node's raw message (server path included), even for a
          // path outside the project. Outside is the denial; inside, a reason.
          sendFn(ws, {
            type: 'git_unstage_result',
            error: await unresolvablePathError(unresolvable, absPath, cwdReal, gitUnresolvableReasons(file), denial),
          })
          return
        }
        if (pathspec === null) {
          sendFn(ws, { type: 'git_unstage_result', error: denial })
          return
        }
        // #7281 — what git receives is the path we validated, not the client's string.
        validatedFiles.push(pathspec)
      }
      if (!stillAuthorized(isAuthorized)) return
      await execImpl(GIT, [...gitArgs, '--literal-pathspecs', 'reset', 'HEAD', '--', ...validatedFiles], {
        cwd: cwdReal,
        timeout: 10000,
        env: gitEnvWithoutPathspecModes(),
      })
      sendFn(ws, { type: 'git_unstage_result', error: null })
    } catch (err) {
      log.error(`git_unstage failed: ${truncateForLog(err.message)}`)
      sendFn(ws, { type: 'git_unstage_result', error: fileOpErrorMessage(err, 'Failed to unstage files') })
    }
  }

  /** Create a git commit with the given message */
  async function gitCommit(ws, message, sessionCwd, isAuthorized, { worktreeRoot, isolated = false } = {}) {
    if (!sessionCwd || isolated) {
      sendFn(ws, { type: 'git_commit_result', hash: null, message: null, error: isolated ? isolatedGitError(sessionCwd) : 'Git commit is not available in this mode' })
      return
    }

    if (!message || typeof message !== 'string' || !message.trim()) {
      sendFn(ws, { type: 'git_commit_result', hash: null, message: null, error: 'Commit message cannot be empty' })
      return
    }

    try {
      const cwdReal = await resolveGitCwd(sessionCwd, worktreeRoot)
      const gitConfig = await resolveGitConfig(cwdReal)
      const gitArgs = gitConfig.args
      if (!stillAuthorized(isAuthorized)) return
      const { stdout } = await execImpl(GIT, [...gitArgs, 'commit', '-m', message.trim()], {
        cwd: cwdReal,
        timeout: 30000,
      })

      // Extract commit hash from output by finding a hex hash before closing bracket
      let hash = null
      const match = stdout.match(/\b([a-f0-9]{7,})\]/)
      if (match) hash = match[1]

      sendFn(ws, {
        type: 'git_commit_result',
        hash,
        message: message.trim(),
        error: null,
      })
    } catch (err) {
      sendFn(ws, {
        type: 'git_commit_result',
        hash: null,
        message: null,
        error: gitFailureReason(err, 'Failed to create commit'),
      })
    }
  }

  /**
   * #6876 — open a PR for the session's current branch without leaving Chroxy.
   * Pushes the branch (creating/updating its `origin` upstream; a no-op when it
   * is already current) then shells out to `gh pr create`. Returns the created
   * PR URL + number to the client, or a clear, operator-actionable error on any
   * failure (gh missing / not authenticated / no origin remote / PR already
   * exists / detached HEAD / base === head). Never claims success on failure.
   *
   * @param {WebSocket} ws
   * @param {{ title?: string, body?: string, base?: string, draft?: boolean }} opts
   * @param {string|null} sessionCwd
   */
  async function gitCreatePR(ws, opts, sessionCwd, isAuthorized, { worktreeRoot, isolated = false } = {}) {
    const title = typeof opts?.title === 'string' ? opts.title.trim() : ''
    const body = typeof opts?.body === 'string' ? opts.body : ''
    const requestedBase = typeof opts?.base === 'string' ? opts.base.trim() : ''
    const draft = opts?.draft === true

    if (!sessionCwd || isolated) {
      sendFn(ws, prResult({ error: isolated ? isolatedGitError(sessionCwd) : 'PR creation is not available in this mode' }))
      return
    }
    if (!title) {
      sendFn(ws, prResult({ error: 'Pull request title cannot be empty' }))
      return
    }

    try {
      const cwdReal = await resolveGitCwd(sessionCwd, worktreeRoot)
      const gitConfig = await resolveGitConfig(cwdReal, true)
      const gitArgs = gitConfig.args

      // 1. Current branch (reject detached HEAD / not-a-repo).
      let branch = null
      try {
        const { stdout } = await execImpl(GIT, [...gitArgs, 'rev-parse', '--abbrev-ref', 'HEAD'], { cwd: cwdReal, timeout: 5000 })
        branch = (stdout || '').trim()
      } catch {
        sendFn(ws, prResult({ error: 'Not a git repository' }))
        return
      }
      if (!branch || branch === 'HEAD') {
        sendFn(ws, prResult({ error: 'Cannot open a PR from a detached HEAD — check out a branch first' }))
        return
      }

      // 2. Base branch — explicit, else the repo default (origin/HEAD).
      const base = requestedBase || (await resolveDefaultBase(execImpl, cwdReal, gitArgs))
      if (base && base === branch) {
        sendFn(ws, prResult({ branch, base, error: `The current branch (${branch}) is the base branch — create a feature branch before opening a PR` }))
        return
      }

      // 3. Push the branch (set upstream). No-op when already up to date.
      if (!stillAuthorized(isAuthorized)) return
      try {
        await execImpl(GIT, [...gitArgs, 'push', '--set-upstream', 'origin', branch], { cwd: cwdReal, timeout: 120000, env: { ...process.env, GIT_PROTOCOL_FROM_USER: '0' } })
      } catch (err) {
        sendFn(ws, prResult({ branch, base: base || null, error: mapPushError(err) }))
        return
      }

      // 4. gh pr create. Pass the body via a temp `--body-file` rather than an
      // inline `--body <text>` argv element: the client schema permits a body up
      // to 50k chars, which can blow past Windows' command-line length limit when
      // inlined. A body-file sidesteps the limit entirely and keeps the body out
      // of argv. The empty-body case writes an empty file (gh reads it as an
      // empty body without opening an editor). (#6934)
      if (!stillAuthorized(isAuthorized)) return
      const bodyDir = createPrivateGitTempDir()
      const bodyFile = join(bodyDir, 'body.md')
      let stdout = ''
      let stderr = ''
      try {
        verifyPrivateGitDir(bodyDir, { empty: true })
        await writeFile(bodyFile, body, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
        verifyPrivateGitDir(bodyDir)

        const args = ['pr', 'create', '--title', title, '--body-file', bodyFile, '--head', branch]
        if (base) args.push('--base', base)
        if (draft) args.push('--draft')

        try {
          const res = await execImpl('gh', args, { cwd: cwdReal, timeout: 120000, env: gitConfigEnv(gitArgs) })
          stdout = res?.stdout || ''
          stderr = res?.stderr || ''
        } catch (err) {
          const mapped = mapGhCreateError(err)
          sendFn(ws, prResult({ branch, base: base || null, error: mapped.message, existingUrl: mapped.existingUrl }))
          return
        }
      } finally {
        // Best-effort cleanup — never fail the create because the temp body-file
        // couldn't be removed.
        await rm(bodyDir, { recursive: true, force: true }).catch(() => {})
      }

      // gh prints the created PR URL on stdout, but can emit it on stderr (or
      // split its output). Parse both streams so a stderr-only URL still yields a
      // success. (#6934)
      const url = extractPrUrl(stdout) || extractPrUrl(stderr)
      if (!url) {
        sendFn(ws, prResult({ branch, base: base || null, error: 'PR command succeeded but gh returned no pull-request URL' }))
        return
      }
      sendFn(ws, prResult({ url, number: extractPrNumber(url), branch, base: base || null, error: null }))
    } catch (err) {
      sendFn(ws, prResult({ error: fileOpErrorMessage(err, 'Failed to create pull request') }))
    }
  }

  return {
    gitStatus,
    gitBranches,
    gitStage,
    gitUnstage,
    gitCommit,
    gitCreatePR,
  }
}
