/**
 * The protected-path / secret-read PERMISSION FLOOR — the SINGLE source of truth,
 * shared by BOTH permission pipelines. #7004.
 *
 * Chroxy has two permission paths, and the floor must be identical on both:
 *   - IN-PROCESS (SDK / BYOK / codex app-server): `permission-manager.js`
 *     `handlePermission` calls {@link isFlooredTarget} before every lenient-mode
 *     short-circuit (auto / an `allow` rule / acceptEdits).
 *   - HOOK-ROUTED (claude-tui and cli-session):
 *     `hooks/permission-hook.sh` decides auto / acceptEdits in SHELL, so it
 *     cannot import this module. It instead consults `POST /permission-floor`
 *     (`ws-permissions.js` `handlePermissionFloorCheck`), which calls the SAME
 *     {@link isFlooredTarget}, and routes a floored target to a real prompt.
 *
 * #7004 was exactly the drift this module exists to prevent: the floor lived
 * only in `permission-manager.js`, which hook-routed providers never traverse,
 * so `auto`/`acceptEdits` on claude-tui read `.env` / `id_rsa` ungated. Keep the
 * floor HERE — never reimplement it in the shell hook or a second JS call site
 * (the #6986/#7001 lesson: divergent copies of a security check are how these
 * bugs happen). A leaf module by design (no EventEmitter, no rule
 * store; its sibling imports are the config-dir resolvers and the path
 * helpers, all leaves themselves) so an HTTP handler can import it without pulling in PermissionManager
 * or joining its permission-rule-store import cycle — the same shape as
 * `redaction.js`, the sanitizer both paths already share.
 *
 * Everything here is PURE except the deliberate symlink resolution (realpath /
 * lstat), which FAILS CLOSED — see {@link isProtectedPathValue}.
 */
import { realpathSync, lstatSync, statSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import path, { resolve, relative, sep, isAbsolute, dirname, basename, join } from 'node:path'
import { resolveTargetComponentwiseSync } from './utils/componentwise-resolver.js'
import { claudeConfigDir, claudeHomeDir } from './utils/claude-config-dir.js'
import { configDir as chroxyConfigDir } from './config-dir.js'
import { configProtectedSubtreePaths } from './utils/config-protected-subtrees.js'
import { createLogger } from './logger.js'
import { isPathWithin } from './utils/path-containment.js'

// #6794 — hardcoded protected-path floor. Even under lenient settings (auto /
// acceptEdits / a broad `allow` rule) Chroxy must not SILENTLY auto-approve a
// path-carrying tool aimed at a repo-control / agent-config directory or a
// secret file. This mirrors Claude Code's own "always ask" floor (desktop
// parity): the target simply falls through to the interactive prompt instead
// of short-circuiting — a floor, never a hard deny.
//
// Protected DIRECTORY segment names, matched at any depth of the path the write
// RESOLVES into (see isProtectedPathValue for the relative-vs-absolute framing
// that keeps a session's own cwd from false-matching). `.config/git` (the XDG
// git-config dir) is a two-segment sequence handled separately, not a bare segment.
const PROTECTED_DIR_SEGMENTS = new Set(['.git', '.claude', '.vscode'])

// #6803 — SECRET FILE names. Distinct from the protected DIRECTORY segments
// above: these carry credentials / private keys, so their floor applies to
// READS as well as writes (mirrors Claude Code's "don't auto-read known
// secrets" floor). The write floor (isProtectedPathTarget) matches the config
// DIRS *and* these secret files; the read floor (isSecretReadTarget) matches
// ONLY these secret files — reading `.git/config` or `.claude/settings.json`
// is a common benign operation and must not prompt, but auto-reading a private
// key or an env file under a broad `allow Read` must not silently succeed.
//
// Matched (as written and in canonical form, see canonicalName) at ANY path segment:
//   - `.env` or `.env.*`                 → env files (.env / .env.local / …)
//   - one of SECRET_FILE_EXACT           → SSH keys, credential dotfiles
//   - a segment ending in an extension in SECRET_FILE_EXTENSIONS → PEM / keys /
//     PKCS#12 keystores
// A floor only ever forces a PROMPT (never a deny), so a rare false positive on
// an unrelated `.key`/`.pem` file is acceptable and conservative.
const SECRET_FILE_EXACT = new Set([
  'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519', // SSH private keys
  '.npmrc', '.pgpass', '.netrc',                // credential dotfiles
  '.credentials.json',                          // claude's stored login, wherever its config dir is
])
// Files that configure what a session loads and runs. Floored for WRITES only
// (full floor); reading one is benign, like the other config files above.
const PROTECTED_WRITE_FILE_NAMES = new Set(['.mcp.json'])
const SECRET_FILE_EXTENSIONS = ['.pem', '.key', '.p12', '.pfx']
// The env-file family: exactly `.env`, or `.env.` followed by anything. Named so
// the #7978 glob analysis below builds its templates from the same two spellings
// isSecretFileSegment tests, rather than from a second copy of them.
const ENV_FILE_NAME = '.env'
const ENV_FILE_PREFIX = '.env.'

// Tool-input fields that name a filesystem target. Presence of one is what
// makes a tool "path-carrying" for the floor (Write/Edit → file_path,
// NotebookEdit → notebook_path, Read/Glob/Grep → file_path/path). A tool with
// none of these (Bash, Task, WebFetch, WebSearch) cannot be floored here —
// command-shaped access is out of scope for a path floor. Exported (#6773) so
// the editedInput whitelist guard test can assert no editable field is ever a
// path field (a path-redirect would let an edit slip past the protected floor).
export const PROTECTED_PATH_INPUT_FIELDS = ['file_path', 'path', 'notebook_path']

/**
 * The paths a patch-shaped `changes` array names: each member's `path`, and the
 * destination of a rename (`kind.move_path`, the app-server `PatchChangeKind`
 * shape). One extraction, used by the protected-path floor and by path-scoped
 * rules, so both look at the same set of paths.
 *
 * `complete` is false when `changes` is not an array, or any member is not an
 * object with a non-empty string `path` and a supported `kind` (`add`, `update`
 * or `delete`, as a string or as `{ type }`), or carries a `move_path` that is
 * neither absent/null nor a non-empty string. A caller that must see every path
 * (a scoped rule) treats an incomplete list as no match; the floor uses the
 * paths that are present.
 * @param {*} changes
 * @returns {{ complete: boolean, paths: string[] }}
 */
// The change kinds the app-server passes, as a bare string (legacy) or as `type`.
const PATCH_CHANGE_KINDS = new Set(['add', 'update', 'delete'])

export function collectChangeTargets(changes) {
  const paths = []
  if (!Array.isArray(changes)) return { complete: false, paths }
  let complete = true
  for (const change of changes) {
    if (!change || typeof change !== 'object') { complete = false; continue }
    if (typeof change.path === 'string' && change.path.length > 0) paths.push(change.path)
    else complete = false
    const kind = change.kind
    if (typeof kind === 'string') {
      // The legacy bare-string form.
      if (!PATCH_CHANGE_KINDS.has(kind)) complete = false
    } else if (kind && typeof kind === 'object' && PATCH_CHANGE_KINDS.has(kind.type)) {
      if (kind.move_path != null) {
        if (typeof kind.move_path === 'string' && kind.move_path.length > 0) paths.push(kind.move_path)
        else complete = false
      }
    } else {
      complete = false
    }
  }
  return { complete, paths }
}

// #6803 — tools whose floor is SECRETS-ONLY (non-mutating reads). handlePermission
// routes these through isSecretReadTarget (env files + key material) instead of
// the full config-dir floor. EVERY OTHER path-carrying tool — the mutating ones
// (Write / Edit / NotebookEdit / apply_patch) and any future tool — gets the full
// isProtectedPathTarget floor. Defaulting the unknown/mutating case to the FULL
// floor is fail-safe: a new write-shaped tool inherits the stronger floor.
export const SECRET_READ_FLOOR_TOOLS = new Set(['Read', 'Glob', 'Grep'])

/**
 * #6803 — is a single path segment (lowercased as written, or canonical — see canonicalName) a known secret FILE?
 * Env files, SSH/credential dotfiles, and PEM/key/keystore extensions. Pure
 * string ops (no regex) so it can't be mangled by a later edit.
 * @param {string} seg  a lowercased or canonical path segment
 * @returns {boolean}
 */
function isSecretFileSegment(seg) {
  if (seg === ENV_FILE_NAME || seg.startsWith(ENV_FILE_PREFIX)) return true
  if (SECRET_FILE_EXACT.has(seg)) return true
  for (const ext of SECRET_FILE_EXTENSIONS) {
    if (seg.length > ext.length && seg.endsWith(ext)) return true
  }
  return false
}

/**
 * #6803 (PR #6873 security review) — credential-DENSE config FILES that must be
 * floored for READS too (not just writes). These live INSIDE a config dir, so
 * the secret-file matcher above misses them, but they routinely carry secrets:
 *   - `.git/config`            — a remote URL can embed a PAT (`https://TOKEN@…`)
 *   - `.git/credentials`       — git's plaintext credential store
 *   - `.config/git/config` + `.config/git/credentials` — the XDG equivalents
 *   - `.claude/settings*.json` — may hold ANTHROPIC_API_KEY / env secrets
 * A broad `allow Read` / auto / bypass must not silently read these (Chroxy
 * streams tool-results to phone/Discord, amplifying any leak). OTHER files in
 * the config dirs (`.claude/skills/*.md`, a secret-free `.vscode/settings.json`)
 * stay un-floored for reads per #6803's intent.
 *
 * Matched as a 2-/3-segment sequence anchored at index `i` of the (lowercased or canonical,
 * `..`-stripped) segment array, so any depth prefix (`sub/.git/config`) matches.
 * Pure string ops (no regex) — consistent with the rest of the floor.
 * @param {string[]} segments  lowercased or canonical path segments
 * @param {number} i           the current segment index
 * @returns {boolean}
 */
function isCredentialConfigSegment(segments, i) {
  // .git/config (PAT-embedded remote URLs), .git/credentials (git store), and
  // the XDG equivalents under .config/git/.
  for (const sequence of CREDENTIAL_CONFIG_SEQUENCES) {
    if (sequence.every((name, k) => segments[i + k] === name)) return true
  }
  // .claude/settings*.json (settings.json / settings.local.json — may hold keys).
  const child = segments[i + 1]
  if (segments[i] === CLAUDE_SETTINGS_DIR && typeof child === 'string' &&
      child.startsWith(CLAUDE_SETTINGS_PREFIX) && child.endsWith(CLAUDE_SETTINGS_SUFFIX)) return true
  return false
}

// The credential-dense config files above, as data (#7978) so the Grep glob
// analysis derives its templates from the same spellings this matcher uses.
const CREDENTIAL_CONFIG_SEQUENCES = [
  ['.git', 'config'], ['.git', 'credentials'],
  ['.config', 'git', 'config'], ['.config', 'git', 'credentials'],
]
const CLAUDE_DIR = '.claude'
const CLAUDE_SETTINGS_DIR = CLAUDE_DIR
const CLAUDE_SETTINGS_PREFIX = 'settings'
const CLAUDE_SETTINGS_SUFFIX = '.json'

// The name a path segment carries: anything from a `:` on, and any trailing
// dots or spaces, are dropped. The trim is a scan from the end, not a regex,
// so a long run of dots or spaces costs linear time.
export function segmentName(seg) {
  const colon = seg.indexOf(':')
  const name = colon === -1 ? seg : seg.slice(0, colon)
  let end = name.length
  while (end > 0 && (name[end - 1] === '.' || name[end - 1] === ' ')) end--
  return name.slice(0, end)
}

// The canonical form of a segment's name (see segmentName): folded wider than
// `toLowerCase()`. Compatibility forms are decomposed and combining marks
// removed, then each character is lower-, upper- and lower-cased again (so a
// capital or small sharp s becomes `ss`). An ASCII name is only lowercased.
// Each segment is also checked as written, so this form only adds matches.
const ASCII_NAME = /^[\x00-\x7f]*$/
export function canonicalName(name) {
  if (ASCII_NAME.test(name)) return name.toLowerCase()
  return [...name.normalize('NFKD').replace(/\p{M}/gu, '')]
    .map((ch) => ch.toLowerCase().toUpperCase().toLowerCase())
    .join('')
}

// canonicalName, computed once per name within one call: every target of a
// call that resolves through the same directories shares its names. Returns
// null, and the caller floors, for a name longer than FLOOR_MAX_NAME_LENGTH or
// once the call's distinct non-ASCII names pass FLOOR_MAX_CALL_CANONICAL
// characters. A resolved path's names include directory names and symlink
// text, which the call's byte budget does not count.
function _canonicalNameIn(name, call) {
  let canonical = call.names.get(name)
  if (canonical !== undefined) return canonical
  if (name.length > FLOOR_MAX_NAME_LENGTH) return null
  if (!ASCII_NAME.test(name)) {
    call.canonical.left -= name.length
    if (call.canonical.left < 0) return null
  }
  canonical = canonicalName(name)
  call.names.set(name, canonical)
  return canonical
}

// A segment whose name (see segmentName) is in the 8.3 short-name form
// (`CLAUDE~1`, `SETTIN~1.JSO`): up to six characters, `~`, digits, and an
// extension of up to three. It floors without a name comparison, under both floors.
const SHORT_NAME_SEGMENT = /^[^~.]{1,6}~\d+(\.[^.]{1,3})?$/

// #8741 — Claude Code's own worktrees live INSIDE the protected `.claude/` dir:
// `EnterWorktree` / `claude --worktree <name>` check one out at
// `<repo>/.claude/worktrees/<name>/`. Flooring `.claude` at any depth forced a
// prompt on every edit inside one; under Auto nobody answers and each cost the
// 300 s timeout. A worktree is a workspace like the cwd itself, so a target
// strictly inside `<cwd>/.claude/worktrees/<name>/` is scanned from `<name>` down:
// its own `.claude/settings*.json`, `.git`, `.env`, keys and config dirs still floor.
const CLAUDE_WORKTREES_DIR = 'worktrees'
// Claude Code accepts `[A-Za-z0-9._-]+` per `/`-separated name segment, refuses
// `.`, `..` and `.git`, and names the directory with each `/` written as `+`
// (`feature/auth` -> `feature+auth`). The floor also refuses a leading dot or
// `+`: a name starts with a letter, digit, `_` or `-`, so one that is itself a
// dotfile or a protected dir (`.claude`, `.git`, `.vscode`, `.env`) is never a root.
const CLAUDE_WORKTREE_NAME = /^[a-z0-9_-][a-z0-9._+-]*$/i
// The carve-out covers PLAIN names only: ASCII letters, digits, space and
// `._-@+()[]$`, not ending in a dot or a space. A path with any other component
// keeps the full scan, which costs a prompt, never access.
const PLAIN_COMPONENT = /^[A-Za-z0-9._@+()[\]$ -]*[A-Za-z0-9_@+()[\]$-]$/

/**
 * #8741 — is `rel` (`relative(base, resolve(base, target))`, the path as
 * written) strictly inside one of Claude Code's worktrees,
 * `<base>/.claude/worktrees/<name>/`, by a path the scan reads as it is?
 * `target` is the raw tool-input value. Decided ONCE, on the path as written,
 * by {@link isProtectedPathValue}; the resolved pass keeps the carve-out only
 * when its resolved path is that same path.
 *
 * Refused (the full scan applies) unless ALL of these hold:
 *   - the raw `target` has no `..` component;
 *   - split on the PLATFORM separator, every component of `rel` is a
 *     {@link PLAIN_COMPONENT}, the first two are exactly `.claude/worktrees`
 *     (as Claude Code spells them) and the third is a
 *     {@link CLAUDE_WORKTREE_NAME};
 *   - there is at least one component below `<name>` — the root itself, and
 *     anything directly in `worktrees/`, stays floored;
 *   - walking down from `.claude` with `lstat`, `.claude`, `.claude/worktrees`
 *     and `<name>` are real directories (`lstat` reports a symlink as not a
 *     directory), and no component below them that exists is a symlink. The
 *     first part is Claude Code's own condition for creating a worktree (a
 *     symlink at any of the three could redirect it); together they keep a path
 *     that only LOOKS like a worktree, or leaves one through a link, floored.
 *     On POSIX a non-directory among the first three also fails the next
 *     `lstat` with `ENOTDIR`, so a test can separate only the symlink half.
 * `ENOENT` below `<name>` ends the walk, since nothing further exists yet; any
 * other error refuses (fail closed). That refusal is also covered by the
 * resolved pass, whose walk fails closed on the same error.
 * @param {string} base
 * @param {string} rel
 * @param {string} target
 * @returns {boolean}
 */
function _insideClaudeWorktree(base, rel, target) {
  if (target.split(/[/\\]+/).includes('..')) return false
  const parts = rel.split(sep)
  if (parts.length < 4 || !parts.every((part) => PLAIN_COMPONENT.test(part))) return false
  if (parts[0] !== CLAUDE_DIR || parts[1] !== CLAUDE_WORKTREES_DIR) return false
  if (!CLAUDE_WORKTREE_NAME.test(parts[2])) return false
  let path = base
  for (let k = 0; k < parts.length; k++) {
    path = join(path, parts[k])
    let stat
    try {
      stat = lstatSync(path)
    } catch (err) {
      return err.code === 'ENOENT' && k >= 3
    }
    // A root component must be a directory (a symlink is not one to `lstat`);
    // below the root, no existing component may be a symlink.
    if (k < 3 ? !stat.isDirectory() : stat.isSymbolicLink()) return false
  }
  return true
}

/**
 * Is `path` an existing file with more than one hard link? A missing target is
 * not; any other `lstat` error answers yes (fail closed).
 * @param {string} path
 * @returns {boolean}
 */
function _hasOtherHardLinks(path) {
  try {
    const stat = lstatSync(path)
    return stat.isFile() && stat.nlink > 1
  } catch (err) {
    return err.code !== 'ENOENT'
  }
}

// The most a single path-tool target may be before the floor decides it
// without resolving it: longer than FLOOR_MAX_TARGET_BYTES (UTF-8), or with more
// than FLOOR_MAX_TARGET_COMPONENTS components (`/`- or `\`-separated, `.` and
// `..` included), it floors. Measured on 573,681 real paths, the deepest had 21
// components and the longest was 335 bytes; Linux's PATH_MAX is 4096 bytes.
// Exported so tests derive their inputs from the same numbers.
export const FLOOR_MAX_TARGET_BYTES = 4096
export const FLOOR_MAX_TARGET_COMPONENTS = 256
// And the most one tool call may carry: more than FLOOR_MAX_CALL_TARGETS path
// targets (path fields and `changes[]` members together), or more than
// FLOOR_MAX_CALL_COMPONENTS components across them, floors the call before any
// target is resolved. A patch touching hundreds of files is far below both.
export const FLOOR_MAX_CALL_TARGETS = 1024
export const FLOOR_MAX_CALL_COMPONENTS = 16384
// The call's symlink-resolving walks share one budget too: past
// FLOOR_MAX_CALL_WALK components walked across all its targets (those a symlink
// adds included), the call floors.
export const FLOOR_MAX_CALL_WALK = 16384
// Filesystem-identity lookups made for the configured Claude config directory in
// one call; past it the call floors. Separate from the walk so a large patch is
// not floored by this budget alone.
export const FLOOR_MAX_CALL_IDENTITY = 16384
// And more than FLOOR_MAX_CALL_BYTES UTF-8 bytes across one call's targets
// floors the call. A thousand-file patch of 250-byte absolute paths is about 250 KB.
export const FLOOR_MAX_CALL_BYTES = 262144
// A path name longer than FLOOR_MAX_NAME_LENGTH characters floors: no
// filesystem here accepts one. And more than FLOOR_MAX_CALL_CANONICAL characters
// of distinct non-ASCII names, from the targets and from what they resolve to,
// floors the call. Characters here are UTF-16 code units, as `length` counts them.
export const FLOOR_MAX_NAME_LENGTH = 255
export const FLOOR_MAX_CALL_CANONICAL = 65536

/**
 * How many `/`- or `\`-separated components `target` has, counting no further
 * than `limit` (so a huge target costs only as much as the bound it is checked
 * against).
 * @param {string} target
 * @param {number} limit
 * @returns {number}
 */
function _componentCount(target, limit) {
  let components = 0
  let inName = false
  for (let i = 0; i < target.length && components <= limit; i++) {
    const code = target.charCodeAt(i)
    if (code === 0x2f || code === 0x5c) {
      inName = false
    } else if (!inName) {
      inName = true
      components++
    }
  }
  return components
}

/**
 * Is `target` over either size bound? Linear in its length.
 * @param {string} target
 * @returns {boolean}
 */
function _exceedsTargetBounds(target) {
  if (Buffer.byteLength(target, 'utf8') > FLOOR_MAX_TARGET_BYTES) return true
  return _componentCount(target, FLOOR_MAX_TARGET_COMPONENTS) > FLOOR_MAX_TARGET_COMPONENTS
}

// #6851 — depth ceiling for the sync deepest-ancestor realpath walk. Absolute
// paths never legitimately nest this deep; the cap only guards a pathological /
// malicious tail (a to-be-created path with hundreds of nonexistent components
// under a symlinked parent), which FAILS CLOSED rather than trust a lexical guess.
const _FLOOR_REALPATH_MAX_DEPTH = 256

/**
 * #6851 — SYNC deepest-existing-ancestor realpath: the symlink-resolving core of
 * the floor's #6851 hardening, and the synchronous sibling of
 * {@link realpathOfDeepestAncestor} in `ws-file-ops/common.js` (BYOK's
 * post-approval confinement). The floor runs inside the SYNCHRONOUS
 * `handlePermission` hot-path, so it cannot await that async twin — it uses
 * `realpathSync` instead.
 *
 * Resolves every symlink in the EXISTING ancestor chain of a (possibly not-yet-
 * created) ABSOLUTE path, then re-appends the non-existent tail components. The
 * naive "realpath the whole target, fall back to the lexical path on ENOENT"
 * pattern has a symlink-escape hole on to-be-created files: a symlinked PARENT
 * plus a non-existent leaf makes the lexical fallback hide the parent symlink.
 * Walking up to the deepest EXISTING ancestor and realpath-ing THAT closes it.
 *
 * FAIL-CLOSED at every ambiguous edge — it THROWS (never returns a lexical
 * guess) when no ancestor resolves or the depth is pathological, and lets a
 * non-ENOENT error (EACCES on a directory, ELOOP on a symlink cycle) propagate,
 * so the floor's `catch` treats the target as protected.
 * @param {string} absPath  an absolute path (may not exist yet)
 * @returns {string} the real path with all symlink ancestors resolved
 */
function realpathDeepestAncestorSync(absPath) {
  if (!isAbsolute(absPath)) {
    // A relative path would resolve against the SERVER process cwd, not the
    // session cwd — fail loudly (and, via the caller's catch, closed).
    throw Object.assign(new Error(`realpathDeepestAncestorSync requires an absolute path, got: ${absPath}`), { code: 'EINVAL' })
  }
  const segments = []
  let cursor = absPath
  for (let i = 0; i < _FLOOR_REALPATH_MAX_DEPTH; i++) {
    try {
      const realAncestor = realpathSync(cursor)
      if (segments.length === 0) return realAncestor
      // `segments` was pushed leaf-first while cursor climbed, so reverse to
      // rebuild ancestor→leaf order for join().
      return join(realAncestor, ...segments.slice().reverse())
    } catch (err) {
      if (err.code !== 'ENOENT') throw err
      const parent = dirname(cursor)
      if (parent === cursor) {
        // Reached the fs root without resolving any ancestor — unreachable on a
        // real OS (`/` always realpaths). FAIL CLOSED: a lexical fallback here
        // would reopen the exact bypass this helper closes.
        throw Object.assign(new Error(`realpathDeepestAncestorSync: no existing ancestor for ${absPath}`), { code: 'ENOENT' })
      }
      segments.push(basename(cursor))
      cursor = parent
    }
  }
  // Depth ceiling hit — FAIL CLOSED rather than trust a pathological tail.
  throw Object.assign(new Error(`realpathDeepestAncestorSync: path depth exceeds ${_FLOOR_REALPATH_MAX_DEPTH}`), { code: 'ENAMETOOLONG' })
}

// #6921/#6928 — the SYNC open(2)-faithful component-wise resolver (the crux of the
// #6921 floor hardening: it applies `..` AFTER following each symlink, unlike the
// lexical `realpath(resolve(base, target))` shape it replaced) now lives in
// `utils/componentwise-resolver.js`, the SINGLE SOURCE shared with the async BYOK
// confinement path (`ws-file-ops/common.js`). Co-locating the two open(2)-faithful
// walks is what keeps them from drifting again — #6928 was a bug present in BOTH
// copies. Imported as `resolveTargetComponentwiseSync` at the top of this file.

/**
 * The configured Claude config directory (CLAUDE_CONFIG_DIR, resolved and
 * canonical exactly as `claudeConfigDir` resolves it) treated like `.claude`.
 *
 * A `.claude`-NAMED root needs nothing here: the segment rules already cover it
 * wherever it sits. Any other name is recognised by its resolved location:
 *   - a dedicated root (the usual case): the full floor covers everything
 *     inside it, and both floors cover `settings*.json` directly inside it, as
 *     they do for `.claude/settings*.json`;
 *   - a root that is `$HOME` or an ancestor of it (the resolver accepts these):
 *     it is NOT floored wholesale, which would prompt for the whole home
 *     directory. Only the `settings*.json` files directly inside it floor.
 * A root the resolver rejects (relative, `/`, an alias of `/`) never reaches
 * here: it resolves to `~/.claude`, which the name rules already cover.
 * Resolved once per call. Returns null when no extra rule applies.
 * @param {{ configRoot?: object|null }} call
 * @returns {{ root: string, broad: boolean }|null}
 */
function _configRootRule(call) {
  if (call.configRoot !== undefined) return call.configRoot
  let root
  let home
  try {
    root = (call.configDirFn ?? claudeConfigDir)()
    home = claudeHomeDir()
  } catch {
    // The resolver itself failed: nothing can be said about the directory, so floor.
    call.configRoot = { root: null, broad: false, anchor: null, anchorId: null, tail: [], anchorAncestorIds: null, failed: true }
    return call.configRoot
  }
  let rule = null
  if (basename(root).toLowerCase() !== CLAUDE_DIR) {
    try { home = realpathSync.native(home) } catch { /* the raw home still gives a prefix test */ }
    // `anchor` is the root, or its deepest EXISTING ancestor when the root is not
    // created yet; `tail` are the missing pieces between them (lowercased).
    rule = { root, broad: false, anchor: null, anchorId: null, tail: [], anchorAncestorIds: null, failed: false }
    try {
      // The root holds $HOME (is it, or an ancestor of it). Both are canonical
      // (native realpath), so the spelling comparison is enough.
      rule.broad = pathPiecesUnder(root, home, path) !== null
      let anchor = root
      const missing = []
      for (;;) {
        const id = _statId(anchor, call)
        if (id !== undefined) { rule.anchor = anchor; rule.anchorId = id; break }
        const parent = dirname(anchor)
        if (parent === anchor) break
        missing.push(basename(anchor).toLowerCase())
        anchor = parent
      }
      rule.tail = missing.reverse()
    } catch {
      rule.failed = true
    }
  }
  call.configRoot = rule
  return rule
}

/** `p` followed by each ancestor, ending at the filesystem root. */
function _withAncestors(p) {
  const chain = [p]
  for (let parent = dirname(p); parent !== chain[chain.length - 1]; parent = dirname(parent)) chain.push(parent)
  return chain
}

/**
 * Which filesystem object is at `p`: a `device:inode` id; null when the
 * filesystem reports inode 0 (identifies nothing); undefined when nothing is
 * there (ENOENT / ENOTDIR). Any other error throws, and callers fail closed.
 * Each distinct lookup is charged to the call's own identity budget
 * ({@link FLOOR_MAX_CALL_IDENTITY}, separate from the component walk) and remembered for
 * the rest of the call; running out of budget throws, so the call floors.
 */
function _statId(p, call) {
  if (call.ids.has(p)) return call.ids.get(p)
  if (--call.idBudget.left < 0) throw Object.assign(new Error('floor: identity lookups exceed the call budget'), { code: 'EBUDGET' })
  let id
  try {
    const st = (call.statFn ?? statSync)(p, { bigint: true })
    id = st.ino === 0n ? null : `${st.dev}:${st.ino}`
  } catch (err) {
    if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') throw err
    id = undefined
  }
  call.ids.set(p, id)
  return id
}

/** A name the filesystem might treat as another (case, normalisation). */
function _sameName(a, b, call) {
  if (a === b) return true
  // Trailing dots and spaces, and a `:` suffix, are not part of a Windows name.
  const ca = _canonicalNameIn(segmentName(a), call)
  const cb = _canonicalNameIn(segmentName(b), call)
  return ca === null || cb === null || ca === cb
}

/**
 * The path pieces of `target` relative to `root` (both absolute), compared
 * case-insensitively so a differently-cased spelling of one directory matches
 * on a case-insensitive volume; null when `target` is not inside `root`.
 * `[]` means the target is the root itself. `pathImpl` is injectable so the
 * Windows spelling is testable from any host.
 * @param {string} root
 * @param {string} target
 * @param {typeof path} pathImpl
 * @returns {string[]|null}
 */
export function pathPiecesUnder(root, target, pathImpl) {
  const rel = pathImpl.relative(root.toLowerCase(), target.toLowerCase())
  if (rel === '') return []
  if (pathImpl.isAbsolute(rel) || rel === '..' || rel.startsWith('..' + pathImpl.sep)) return null
  return rel.split(/[/\\]+/).filter((s) => s.length > 0)
}

/**
 * How the absolute `real` relates to the configured root, by spelling first and
 * then by filesystem object, so a name the filesystem treats as equivalent (a
 * case or Unicode-normalisation variant, a second path) is recognised too. A
 * root that is not created yet is matched through its deepest existing ancestor
 * (by identity) plus the missing tail (by name).
 *   inside: the pieces of `real` below the root, or null when not inside it
 *   covers: `real` is the root or an ancestor of it (a search from there
 *           reaches the root)
 * Throws on a stat error other than "nothing there", or when the call's budget
 * is spent; callers fail closed.
 */
function _rootRelation(rule, real, wantCovers, call) {
  let inside = pathPiecesUnder(rule.root, real, path)
  let covers = wantCovers && pathPiecesUnder(real, rule.root, path) !== null
  if (rule.anchorId === null || rule.anchorId === undefined) return { inside, covers }
  if (inside === null || (wantCovers && !covers)) {
    // Top-down, so the first missing directory ends the walk: nothing below it exists.
    for (const dir of _withAncestors(real).reverse()) {
      const id = _statId(dir, call)
      if (id === undefined) break
      if (id !== rule.anchorId) continue
      const rest = pathPiecesUnder(dir, real, path) ?? []
      let k = 0
      while (k < rest.length && k < rule.tail.length && _sameName(rest[k], rule.tail[k], call)) k++
      if (k === rule.tail.length) {
        if (inside === null) inside = rest.slice(k)
      } else if (k === rest.length) {
        covers = true // `real` is above the root, reached through directories not created yet
      }
    }
    if (wantCovers && !covers) {
      const realId = _statId(real, call)
      if (realId) {
        if (rule.anchorAncestorIds === null) {
          rule.anchorAncestorIds = new Set()
          for (const dir of _withAncestors(rule.anchor)) {
            const id = _statId(dir, call)
            if (id) rule.anchorAncestorIds.add(id)
          }
        }
        covers = rule.anchorAncestorIds.has(realId)
      }
    }
  }
  return { inside, covers }
}

/**
 * The verdict for a target `inside` the configured root (see
 * {@link _configRootRule}): is it floored? `inside` are its pieces below the
 * root. Dedicated root: everything under the full floor; `settings*.json`
 * directly inside under both. Broad root (holds $HOME): only the latter.
 * Exported so the Windows spelling can be tested from any host.
 * @param {string[]} inside
 * @param {boolean} broad
 * @param {boolean} secretsOnly
 * @param {object} call
 * @returns {boolean}
 */
export function configRootVerdict(inside, broad, secretsOnly, call) {
  if (!broad && !secretsOnly) return true
  if (inside.length === 0) return false
  // The first piece sits where `.claude` has `settings*.json`: test it in the
  // same two forms and with the same matcher as the `.claude` rule.
  const first = segmentName(inside[0])
  if (SHORT_NAME_SEGMENT.test(first)) return true
  const canonical = _canonicalNameIn(first, call)
  if (canonical === null) return true
  return isCredentialConfigSegment([CLAUDE_DIR, first], 0) || isCredentialConfigSegment([CLAUDE_DIR, canonical], 0)
}

/**
 * Does the already-resolved absolute `resolved` hit the configured config
 * directory's rules? Applies whether or not the target sits in a workspace
 * the worktree carve-out admits. Fails closed.
 * @param {string} resolved
 * @param {boolean} secretsOnly
 * @param {object} call
 * @returns {boolean}
 */
function _hitsConfigRoot(resolved, secretsOnly, call) {
  const rule = _configRootRule(call)
  if (rule === null) return false
  if (rule.failed) return true
  try {
    const { inside } = _rootRelation(rule, resolved, false, call)
    if (inside === null) return false
    return configRootVerdict(inside, rule.broad, secretsOnly, call)
  } catch {
    return true
  }
}

/**
 * #6851 — the pure segment scan, factored out of {@link isProtectedPathValue} so
 * the lexical pass and the symlink-resolved pass share ONE matcher. Given a
 * resolution `base` and an already-resolved absolute `resolved` target, applies
 * the #6806 relative-vs-absolute framing (below) and tests each segment. String
 * ops only.
 *
 * #8741 — when `carved` (see {@link isProtectedPathValue}), the target is
 * strictly inside `<base>/.claude/worktrees/<name>/` and is scanned from
 * `<name>` down, so the `.claude` and `worktrees` above the worktree are not
 * counted while everything inside it is.
 *
 * #6806 — the discriminator is whether the resolved target stays INSIDE base's
 * own subtree:
 *   - UNDER base → scan the path RELATIVE to base, so base's own prefix segments
 *     (its `.claude`) are excluded and a benign in-workspace write is never
 *     floored. Under-base relatives never contain `..`.
 *   - ESCAPES base (a `..`-traversal ABOVE it — itself suspicious) → scan the
 *     RESOLVED ABSOLUTE path, so a protected segment sitting in base's PREFIX
 *     (the very `.claude/` a worktree lives under, reached by `../../x`) is
 *     caught. The floor only ever forces a PROMPT, so over-flooring a sibling
 *     traversal (already escaping the workspace) is safe and conservative.
 * @param {string} base
 * @param {string} resolved  an absolute path already resolved against base
 * @param {boolean} secretsOnly
 * @param {boolean} carved  `resolved` is inside a worktree the carve-out admits
 * @param {{ names: Map<string, string>, canonical: { left: number } }} call
 *   the canonical names computed in this call, and the characters left to compute
 * @returns {boolean}
 */
function _scanResolvedTarget(base, resolved, secretsOnly, carved, call) {
  // A temp dir written with 8.3 short names (see _withExpandedTmpDir): the
  // paths with that prefix expanded get the full scan, and the paths as given
  // get every check except the short-name rule, which only the temp dir's own
  // known names would trip there (the names below the prefix are the same in
  // both, and the first scan judges them). Floored when either scan floors, so
  // a protected root spelled either way is still matched. The expanded paths
  // are rewritten alike; a carve-out whose relative path that changes is
  // dropped, so the target gets the full scan.
  const expandedBase = _withExpandedTmpDir(base, call)
  const expandedResolved = _withExpandedTmpDir(resolved, call)
  if (expandedBase === base && expandedResolved === resolved) return _scanTargetForm(base, resolved, secretsOnly, carved, true, call)
  const expandedCarved = carved && relative(expandedBase, expandedResolved) === relative(base, resolved)
  return _scanTargetForm(expandedBase, expandedResolved, secretsOnly, expandedCarved, true, call) ||
    _scanTargetForm(base, resolved, secretsOnly, carved, false, call)
}

/**
 * One spelling of a target through the segment scan and the protected-root
 * checks (see {@link _scanResolvedTarget}). `shortNames` applies the 8.3
 * short-name rule.
 * @param {string} base
 * @param {string} resolved
 * @param {boolean} secretsOnly
 * @param {boolean} carved
 * @param {boolean} shortNames
 * @param {object} call
 * @returns {boolean}
 */
function _scanTargetForm(base, resolved, secretsOnly, carved, shortNames, call) {
  const rel = relative(base, resolved)
  // Target is inside base's own subtree when the relative path neither is nor
  // begins with `..` (and isn't a foreign absolute — a Windows cross-drive
  // `relative()` can return one). Empty rel = the target IS base (still "inside").
  const underCwd = rel === '' ||
    (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep))
  const scanned = underCwd ? rel : resolved
  // Split on BOTH separators (#6928): `scanned` is a native-sep resolved path
  // here, but a separator-agnostic split keeps the segment scan robust to any
  // foreign `\`/`/` that survives (and can never wrongly merge two segments — a
  // filename cannot contain a separator on the platform that produced it).
  const pieces = scanned.split(/[/\\]+/).filter((s) => s.length > 0 && s !== '..')
  const names = pieces.map(segmentName)
  // #8741 — start the scan at `<name>`. `carved` means `rel` is a path
  // `_insideClaudeWorktree` admitted: every native component is a
  // PLAIN_COMPONENT (no separator of either kind, never empty or `..`), so its
  // first three native components are also `pieces[0..2]`.
  const start = carved ? 2 : 0
  for (let i = start; shortNames && i < names.length; i++) {
    if (SHORT_NAME_SEGMENT.test(names[i])) return true
  }
  // Each segment is checked as written (lowercased) and in canonical form; a
  // match in either floors, and so does a name with no canonical form computed.
  const canonical = []
  for (const name of names) {
    const form = _canonicalNameIn(name, call)
    if (form === null) return true
    canonical.push(form)
  }
  return _matchesProtectedSegments(pieces.map((p) => p.toLowerCase()), start, secretsOnly) ||
    _matchesProtectedSegments(canonical, start, secretsOnly) ||
    _hitsConfigRoot(resolved, secretsOnly, call) ||
    _hitsInboxSocketDir(resolved, call) ||
    _isSessionsDir(resolved, call) ||
    _hitsChroxyControlState(resolved, secretsOnly, call)
}

// Claude Code's inbox sockets live under this directory. It is matched by its
// absolute spelling, with and without the macOS `/private` prefix, and as a
// prefix: every path at or below it floors, under both floors. The real-path
// pass resolves `/tmp` to `/private/tmp` on macOS, so the second spelling is
// what a symlinked or relative route arrives as; on other hosts it is a literal.
const INBOX_SOCKET_DIR = 'cc-socks'
const INBOX_SOCKET_PREFIXES = [['tmp', INBOX_SOCKET_DIR], ['private', 'tmp', INBOX_SOCKET_DIR]]
const CLAUDE_SESSIONS_DIR = 'sessions'

// Chroxy's own per-session control files and state. No lenient mode and no
// allow rule answers for a tool call aimed at them: they floor like `.git` does.
//   - The per-session control files under the OS temp dir, under both floors:
//     everything at or below one of the bases a session class creates
//     (`CliSession.PERMISSION_MODE_SIDECAR_BASE`, `ClaudeTuiSession.SINK_BASE`,
//     `DockerByokSession.ENV_FILE_BASE`), at any depth, except the
//     `attachments/` subtree of a session directory directly below a base, where
//     a claude-tui session writes the message attachments the agent reads. Names
//     are compared in canonical form (see `_tmpControlRelation`), so a spelling
//     the filesystem treats as the same name is the same name; a misspelt
//     `attachments` is simply not the attachments subtree.
//     tests/permission-floor-chroxy-control.test.js fails if a base moves.
//   - The Chroxy config directory (`configDir()`, which follows
//     CHROXY_CONFIG_DIR), under both floors: the daemon's configuration, tokens,
//     logs and the scoped hook settings. The session worktrees Chroxy creates
//     inside it (CHROXY_CONFIG_WORKSPACE_SUBTREES, strictly below a named
//     worktree) are workspaces and are judged like any other directory.
//   - The installed `hooks/` directory beside this module, which holds the
//     permission hook itself: under the full (write) floor. Reading it is benign.
// A recursive search that can reach any of these is judged too, see
// `_searchCoversChroxyControl`.
function chroxyControlTmpRoots () {
  const base = tmpdir()
  return [join(base, 'chroxy-claude-cli'), join(base, 'chroxy-claude-tui'), join(base, 'chroxy-byok')]
}
export const CHROXY_CONTROL_TMP_DIRS = Object.freeze(chroxyControlTmpRoots().map((p) => basename(p)))

/**
 * The OS temp dir as written and as the filesystem spells it in full, when the
 * written form holds an 8.3 short name (a Windows `%TEMP%` under a long user or
 * profile name, such as `C:\Users\LONGNA~1\AppData\Local\Temp`). The floor's own
 * resolution keeps short names (Node's `realpathSync` does not expand them), so
 * without this a target under the temp dir floors in the written spelling for
 * its short names, and is not recognised under the temp bases in the expanded
 * one. Null when there is nothing to expand or the expansion fails. Once per call.
 * @param {object} call
 * @returns {{ root: string, written: string[], expanded: string }|null}
 */
function _expandedTmpDir(call) {
  if (call.tmpExpansion !== undefined) return call.tmpExpansion
  call.tmpExpansion = null
  try {
    const pathImpl = call.pathImpl ?? path
    const written = call.tmpDirFn ? call.tmpDirFn() : tmpdir()
    const pieces = _pathPieces(written, pathImpl)
    if (!pieces.some((piece) => SHORT_NAME_SEGMENT.test(segmentName(piece)))) return null
    const expanded = (call.nativeRealpathFn ?? realpathSync.native)(written)
    if (typeof expanded === 'string' && pathImpl.isAbsolute(expanded) && expanded !== written) {
      call.tmpExpansion = { root: _pathRoot(written, pathImpl), written: pieces, expanded }
    }
  } catch { /* no expansion: the written spelling is judged as it is */ }
  return call.tmpExpansion
}

/**
 * The absolute `p` with a leading temp-dir prefix in its written short-name
 * spelling replaced by the expanded one (see _expandedTmpDir); otherwise `p`
 * unchanged. A piece matches only as the same name: exactly, or on Windows
 * differing in ASCII case alone. Nothing below the prefix is rewritten, so every
 * name the target adds is judged as written, short names included.
 * @param {string} p
 * @param {object} call
 * @returns {string}
 */
function _withExpandedTmpDir(p, call) {
  const tmp = _expandedTmpDir(call)
  if (tmp === null) return p
  const pathImpl = call.pathImpl ?? path
  const pieces = _pathPieces(p, pathImpl)
  if (pieces.length < tmp.written.length) return p
  const same = (a, b) => a === b || (pathImpl.sep === '\\' && ASCII_PRINTABLE.test(a) && ASCII_PRINTABLE.test(b) && a.toLowerCase() === b.toLowerCase())
  if (!same(_pathRoot(p, pathImpl), tmp.root)) return p
  for (let i = 0; i < tmp.written.length; i++) {
    if (!same(pieces[i], tmp.written[i])) return p
  }
  return pathImpl.join(tmp.expanded, ...pieces.slice(tmp.written.length))
}
const ASCII_PRINTABLE = /^[\x20-\x7e]*$/

/** The root of `p` (`/`, `C:\\`, `\\\\server\\share\\`), with `/` written as `\\` on Windows. */
function _pathRoot(p, pathImpl) {
  const root = pathImpl.parse(p).root
  return pathImpl.sep === '\\' ? root.replace(/\//g, '\\') : root
}

/** The non-empty pieces of `p`, split on the platform's separators (`/` alone on POSIX). */
function _pathPieces(p, pathImpl) {
  return p.split(pathImpl.sep === '\\' ? /[/\\]+/ : /\/+/).filter((piece) => piece.length > 0)
}
/**
 * The installed `hooks/` directory beside the module at `moduleUrl`, or null
 * when the module was not loaded from a file (a test runner or bundler that
 * serves modules over another scheme), so that loading this module never
 * throws. A root that cannot be determined is listed by nothing.
 * @param {string} moduleUrl
 * @returns {string|null}
 */
function hooksDirFor(moduleUrl) {
  let parsed
  try { parsed = new URL(moduleUrl) } catch { return null }
  if (parsed.protocol !== 'file:') return null
  return fileURLToPath(new URL('../hooks', parsed))
}
export const CHROXY_HOOKS_DIR = hooksDirFor(import.meta.url)

// Reported once per process: the floor could not name the installed hooks
// directory, so it judges every path through a directory named `hooks` instead.
const floorLog = createLogger('permission-floor')
let _unknownHooksDirReports = 0
function _reportUnknownHooksDir() {
  if (_unknownHooksDirReports > 0) return
  _unknownHooksDirReports++
  floorLog.warn('The installed hooks directory could not be named from the module location; writes to any path through a directory named "hooks" will ask for permission')
}

/**
 * Is `resolved` at or below a directory named `hooks` (compared in lowercased
 * segment form)? The stand-in for the installed hooks directory when that
 * directory cannot be named.
 * @param {string} resolved
 * @returns {boolean}
 */
function _throughHooksSegment(resolved) {
  return resolved.split(/[/\\]+/).some((piece) => piece.length > 0 && segmentName(piece).toLowerCase() === 'hooks')
}
const CHROXY_CONFIG_WORKSPACE_SUBTREES = [['worktrees'], ['orchestration', 'worktrees']]

// The one subtree of a session directory that is not control state.
const TMP_SESSION_ATTACHMENTS_DIR = 'attachments'

/**
 * The canonical pieces of the absolute `target` below the absolute `root`
 * (both compared name by name in canonical form, see canonicalName), `[]` when
 * they are the same path, or null when `target` is not at or below `root`.
 * Throws when a name has no canonical form computed, so the caller floors.
 * @param {string} root
 * @param {string} target
 * @param {object} call
 * @returns {string[]|null}
 */
function _canonicalPiecesUnder(root, target, call) {
  const forms = (p) => p.split(/[/\\]+/).filter((piece) => piece.length > 0).map((piece) => {
    const form = _canonicalNameIn(segmentName(piece), call)
    if (form === null) throw new Error('name has no canonical form')
    return form
  })
  const rootPieces = forms(root)
  const targetPieces = forms(target)
  if (targetPieces.length < rootPieces.length) return null
  for (let i = 0; i < rootPieces.length; i++) {
    if (rootPieces[i] !== targetPieces[i]) return null
  }
  return targetPieces.slice(rootPieces.length)
}

/**
 * How the absolute `resolved` relates to the per-session temp bases:
 *   'control'      at or below a base, outside an attachments subtree (floors);
 *   'attachments'  `<base>/<session>/attachments`, or below it;
 *   'above'        a strict ancestor of a base (a recursive search reaches it);
 *   null           none of these.
 * A name whose canonical form cannot be computed answers 'control'.
 * @param {string} resolved
 * @param {object} call
 * @returns {'control'|'attachments'|'above'|null}
 */
function _tmpControlRelation(resolved, call) {
  let above = false
  try {
    for (const root of _protectedRoots(call).control.tmp) {
      const inside = _canonicalPiecesUnder(root, resolved, call)
      if (inside !== null) {
        if (inside.length < 2 || inside[1] !== TMP_SESSION_ATTACHMENTS_DIR) return 'control'
        // The exempt name is compared unstripped, so `attachments.` and
        // `attachments:x` (which segmentName strips to it) are not the subtree.
        const raw = resolved.split(/[/\\]+/).filter((piece) => piece.length > 0)
        return _canonicalNameIn(raw[raw.length - inside.length + 1], call) === TMP_SESSION_ATTACHMENTS_DIR ? 'attachments' : 'control'
      }
      const below = _canonicalPiecesUnder(resolved, root, call)
      if (below !== null && below.length > 0) above = true
    }
  } catch {
    return 'control'
  }
  return above ? 'above' : null
}

/**
 * A path resolved through its deepest existing ancestor. A component that is
 * not a directory (ENOTDIR) means the path cannot exist, which is the same
 * answer as a component that is missing: it names only itself.
 * @param {string} p  an absolute path
 * @returns {string}
 */
function _resolveRoot(p) {
  try {
    return realpathDeepestAncestorSync(p)
  } catch (err) {
    if (err?.code !== 'ENOTDIR') throw err
    const parent = dirname(p)
    if (parent === p) throw err
    return join(_resolveRoot(parent), basename(p))
  }
}

/**
 * One protected directory set: each written path and its symlink-resolved
 * form, so a root that is itself a link (or reached through one) is recognised
 * from either side. `failed` is set when a path could not be resolved at all
 * (for example EACCES on a parent); the written paths are still listed, and the
 * caller then treats everything at or under them as the directory.
 */
function _rootEntry(written, call) {
  const resolveFn = call.resolveRootFn ?? _resolveRoot
  const paths = new Set(written)
  let failed = false
  for (const p of written) {
    try { paths.add(resolveFn(p)) } catch { failed = true }
  }
  return { paths: [...paths], failed }
}

/**
 * The protected directories, resolved once per call. The sessions directory and
 * the inbox directories are resolved independently, so a failure in one never
 * reaches the other, and a failure affects only targets at or under that
 * directory's written path (or a search reaching it), never an ordinary read.
 * A config directory that cannot be determined at all names no sessions
 * directory: the configured-root rule already decides for that case.
 * @param {object} call
 * @returns {{ sessions: { paths: string[], failed: boolean }, inbox: { paths: string[] } }}
 */
function _protectedRoots(call) {
  if (call.protectedRoots !== undefined) return call.protectedRoots
  let sessions = { paths: [], failed: false }
  try {
    sessions = _rootEntry([join((call.configDirFn ?? claudeConfigDir)(), CLAUDE_SESSIONS_DIR)], call)
  } catch { /* see above */ }
  // The inbox roots are POSIX paths; there is nothing to resolve elsewhere.
  const inbox = _rootEntry(call.inboxDirs ?? (sep === '/' ? ['/tmp/' + INBOX_SOCKET_DIR, '/private/tmp/' + INBOX_SOCKET_DIR] : []), call)
  // Chroxy's control state. A root that cannot be determined at all is listed
  // by nothing, and a root that cannot be resolved keeps its written path. A
  // failure here can only add a prompt: a target whose names have no
  // canonical form floors, as it does everywhere in the floor.
  // Each control root is also listed with a short-name temp-dir prefix
  // expanded, so a target spelled either way is matched against it.
  const bothSpellings = (roots) => [...new Set([...roots, ...roots.map((root) => _withExpandedTmpDir(root, call))])]
  let controlTmp = { paths: [], failed: false }
  let controlConfig = { paths: [], failed: false }
  let controlConfigSubtrees = { paths: [], failed: false }
  let controlHooks = { paths: [], failed: false }
  try {
    // As written and, when the temp dir is written with short names, as
    // expanded (see _expandedTmpDir): a target can be spelled either way.
    const written = call.tmpDirFn ? CHROXY_CONTROL_TMP_DIRS.map((name) => join(call.tmpDirFn(), name)) : chroxyControlTmpRoots()
    controlTmp = _rootEntry(bothSpellings(written), call)
  } catch { /* see above */ }
  try {
    controlConfig = _rootEntry(bothSpellings([chroxyConfigDir()]), call)
  } catch { /* see above */ }
  // The protected subtrees of the config directory (the file-operation rules'
  // list), each as spelled under the root and as resolved, so a subtree that is
  // a link to a directory elsewhere (even one inside a worktree or the session's
  // project) is judged at its target too.
  try {
    controlConfigSubtrees = _rootEntry(controlConfig.paths.flatMap(configProtectedSubtreePaths), call)
  } catch { /* see above */ }
  // A hooks directory that cannot be named is reported once and judged by name
  // instead: every path through a directory named `hooks`.
  const hooksDir = call.hooksDir !== undefined ? call.hooksDir : CHROXY_HOOKS_DIR
  const hooksUnknown = hooksDir === null
  if (hooksUnknown) _reportUnknownHooksDir()
  try {
    if (!hooksUnknown) controlHooks = _rootEntry(bothSpellings([hooksDir]), call)
  } catch { /* see above */ }
  call.protectedRoots = {
    sessions,
    inbox: { paths: inbox.paths },
    control: { tmp: controlTmp.paths, config: controlConfig.paths, configSubtrees: controlConfigSubtrees.paths, hooks: controlHooks.paths, hooksUnknown },
  }
  return call.protectedRoots
}

/**
 * Is the absolute `resolved` at or below an inbox socket directory? Compared
 * case-insensitively, against the resolved form of each directory first (so a
 * target of any depth, such as a root that resolves to `/sockets`, is judged),
 * then in both the lowercased and the canonical spelling of each name. A name
 * that cannot be canonicalised floors.
 * @param {string} resolved
 * @param {object} call
 * @returns {boolean}
 */
function _hitsInboxSocketDir(resolved, call) {
  if (_protectedRoots(call).inbox.paths.some((root) => pathPiecesUnder(root, resolved, path) !== null)) return true
  const raw = resolved.split(/[/\\]+/).filter((s) => s.length > 0 && s !== '..')
  // A Windows drive (`C:`) is the root, not a directory name.
  if (sep === '\\' && /^[A-Za-z]:$/.test(raw[0] ?? '')) raw.shift()
  const pieces = raw.map(segmentName)
  if (pieces.length < 2) return false
  const lowered = pieces.map((p) => p.toLowerCase())
  const canonical = []
  for (const name of pieces) {
    const form = _canonicalNameIn(name, call)
    if (form === null) return true
    canonical.push(form)
  }
  return INBOX_SOCKET_PREFIXES.some((prefix) =>
    [lowered, canonical].some((names) => prefix.every((name, i) => names[i] === name)))
}

/**
 * Is `resolved` the `sessions` directory of the configured Claude config
 * directory itself, in either spelling? A search rooted there reaches every key
 * file inside it, which the file-name rule alone does not see. A file inside it
 * is judged by its own name, so ordinary files there are unaffected. When the
 * directory could not be resolved, everything at or under its written path
 * counts as it.
 * @param {string} resolved
 * @param {object} call
 * @returns {boolean}
 */
function _isSessionsDir(resolved, call) {
  const { paths, failed } = _protectedRoots(call).sessions
  return paths.some((root) => {
    const inside = pathPiecesUnder(root, resolved, path)
    return inside !== null && (failed || inside.length === 0)
  })
}

/**
 * Does a recursive content search rooted at the absolute `resolved`, strictly
 * above the sessions directory, reach it? Claude Code's Grep passes `--hidden`
 * (see the #7978 section), so a route through a dot-named directory counts:
 * a search from `$HOME` reaches `~/.claude/sessions`.
 * @param {string} resolved
 * @param {object} call
 * @returns {boolean}
 */
function _searchReachesSessions(resolved, call) {
  return _protectedRoots(call).sessions.paths.some((root) => {
    const below = pathPiecesUnder(resolved, root, path)
    return below !== null && below.length > 0
  })
}

/**
 * Are `inside` (the lowercased pieces of a path below the Chroxy config
 * directory) strictly inside one of the session worktrees Chroxy keeps there?
 * @param {string[]} inside
 * @returns {boolean}
 */
function _insideConfigWorkspace(inside) {
  return CHROXY_CONFIG_WORKSPACE_SUBTREES.some((subtree) =>
    inside.length > subtree.length && subtree.every((name, i) => inside[i] === name))
}

/**
 * Is the absolute `resolved` Chroxy's per-session control state (at or below a
 * temp base, outside an attachments subtree, see `_tmpControlRelation`), or
 * inside its config directory (see the comment above CHROXY_CONTROL_TMP_DIRS)?
 * Compared against each root as written and as resolved, so a root that is
 * itself a link, or is reached through one, is recognised from either side.
 * @param {string} resolved
 * @param {boolean} secretsOnly  the read floor: the hooks directory is not judged
 * @param {object} call
 * @returns {boolean}
 */
function _hitsChroxyControlState(resolved, secretsOnly, call) {
  const { config, configSubtrees, hooks, hooksUnknown } = _protectedRoots(call).control
  if (_tmpControlRelation(resolved, call) === 'control') return true
  if (!secretsOnly && hooks.some((root) => pathPiecesUnder(root, resolved, path) !== null)) return true
  if (!secretsOnly && hooksUnknown && _throughHooksSegment(resolved)) return true
  if (configSubtrees.some((root) => pathPiecesUnder(root, resolved, path) !== null)) return true
  return config.some((root) => {
    const inside = pathPiecesUnder(root, resolved, path)
    return inside !== null && !_insideConfigWorkspace(inside)
  })
}

/**
 * Can a search rooted at the absolute `resolved` reach Chroxy's per-session
 * control files or its config directory, where a direct read of them would
 * floor? A Grep reads every file it reaches, and its `glob` cannot be shown to
 * avoid them: both hold files of any name. A search rooted at or below a base
 * (outside an attachments subtree) or inside the config directory floors
 * through `_hitsChroxyControlState`; one rooted in an attachments subtree does
 * not. Here: a search rooted above a temp base or above the config directory
 * (`$HOME`, `/`, the temp dir itself) floors for a Grep (`recursive`). A Glob
 * returns names only and is not judged there. A project-rooted search reaches
 * none of these.
 * @param {string} resolved
 * @param {boolean} recursive  the search reads the files it reaches (Grep)
 * @param {object} call
 * @returns {boolean}
 */
function _searchCoversChroxyControl(resolved, recursive, call) {
  if (!recursive) return false
  if (_tmpControlRelation(resolved, call) === 'above') return true
  const { config, configSubtrees } = _protectedRoots(call).control
  return [...config, ...configSubtrees].some((root) => {
    const below = pathPiecesUnder(resolved, root, path)
    return below !== null && below.length > 0
  })
}

/**
 * The home-directory reading of a target the tools expand: `~` and `~/rest`
 * name the home directory, and `~name/rest` a sibling of it. Null for any
 * other target.
 * @param {string} target
 * @returns {string|null}
 */
function _homeExpanded(target) {
  if (typeof target !== 'string' || !target.startsWith('~')) return null
  const slash = target.search(/[/\\]/)
  const head = slash === -1 ? target : target.slice(0, slash)
  const rest = slash === -1 ? '' : target.slice(slash + 1)
  const home = homedir()
  if (typeof home !== 'string' || home.length === 0) return null
  const dir = head === '~' ? home : join(dirname(home), head.slice(1))
  return rest.length > 0 ? join(dir, rest) : dir
}

/**
 * Does any segment from `start` on match the floor's names? `segments` are
 * already in the form to compare (lowercased, or canonical).
 * @param {string[]} segments
 * @param {number} start
 * @param {boolean} secretsOnly
 * @returns {boolean}
 */
function _matchesProtectedSegments(segments, start, secretsOnly) {
  for (let i = start; i < segments.length; i++) {
    const seg = segments[i]
    // Secret files, and credential-dense config files, are floored under BOTH
    // the read and the write floor (PR #6873 review — the read floor must not
    // silently auto-read .git/config, git credentials, or .claude/settings*.json).
    if (isSecretFileSegment(seg)) return true
    if (isCredentialConfigSegment(segments, i)) return true
    if (secretsOnly) continue
    // Config DIRS (any file within them) are floored only under the full (write)
    // floor; a read of a NON-credential config file stays un-prompted.
    if (PROTECTED_DIR_SEGMENTS.has(seg)) return true
    if (PROTECTED_WRITE_FILE_NAMES.has(seg)) return true
    if (seg === '.config' && segments[i + 1] === 'git') return true
  }
  return false
}

/**
 * #6794 / #6806 / #6851 — is a single path value protected, resolved against
 * `base` (the session cwd)?
 *
 * TWO passes, ORed — a hit on EITHER floors the target:
 *   (1) LEXICAL (the pre-#6851 floor, unchanged). `resolve()` absorbs absolute
 *       paths, a leading `./`, and `..` traversal; the resolved path is scanned
 *       segment-by-segment ({@link _scanResolvedTarget}). String ops, plus the
 *       #8741 worktree lstat walk for a `.claude/worktrees/<name>/…` target —
 *       fast, and every input the old floor flagged still flags, except an
 *       ordinary file inside one of Claude Code's own worktrees.
 *   (2) #6851/#6921 SYMLINK. The lexical pass is symlink-BLIND: because
 *       `resolve()` collapses `..` textually, a symlink in cwd's PREFIX (the
 *       chroxy agent worktree can live under a *symlink* to a real `.claude/`),
 *       a symlinked COMPONENT of the target, OR a `..` that FOLLOWS a symlinked
 *       component can make a path that lexically looks OUTSIDE a protected dir
 *       RESOLVE INTO `.git`/`.claude`/`.vscode`/`.config/git` or a secret file
 *       (and vice-versa). Pass (2) resolves the base to its real path, then walks
 *       the target COMPONENT BY COMPONENT via
 *       {@link resolveTargetComponentwiseSync} — following each symlink and
 *       applying each `..` against the resolved-so-far REAL path, exactly as
 *       `open(2)` does — and re-runs the SAME segment scan. It only ADDS matches
 *       on top of (1); it never un-floors a lexical hit (pass (1) already
 *       returned). The raw (NOT pre-`resolve`d) target is handed to the walker so
 *       its `..` survives to be applied post-symlink — the #6921 fix. The earlier
 *       #6851 shape (`realpathDeepestAncestorSync(resolve(realBase, target))`)
 *       could not close this: both `resolve()` and Node's `realpathSync` collapse
 *       `..` LEXICALLY, so a `..` after a symlinked component was cancelled before
 *       any symlink was followed.
 *
 * FAIL-CLOSED: any error resolving the real paths (EACCES on a directory, ELOOP
 * on a symlink cycle/depth bomb, an unresolvable base) is treated as PROTECTED —
 * the floor forces the interactive prompt, never assumes the target is safe. The
 * floor only ever forces a PROMPT (never a hard deny), so over-flooring an
 * ambiguous resolution is conservative and correct.
 *
 * #6922 — TOCTOU: this resolution happens at permission-CHECK time and is NOT
 * atomic with the downstream read/write. A symlink anywhere in the path can be
 * swapped between this check and the executor's `open` (e.g. via an un-floored
 * `Bash` step interleaved with the write), so a benign realpath here does not
 * GUARANTEE a benign open later. This floor is defense-in-depth / prompt-only,
 * and chroxy does not own the downstream `open` for SDK/TUI/codex providers, so a
 * fully atomic guard (`openat2(RESOLVE_NO_SYMLINKS)` held across the write) is not
 * achievable at this layer. Do not over-trust the resolved path as an atomic
 * guarantee — see #6922.
 *
 * #6806 — WHICH segments each pass scans, and the #6794 worktree false-positive
 * guard it preserves, live in {@link _scanResolvedTarget}. #6803 —
 * `secretsOnly` narrows the match to SECRET / credential files (the read floor);
 * the full (write) floor passes `secretsOnly = false`.
 * @param {string} target  a path value from a tool input
 * @param {string} base    the resolution base (session cwd)
 * @param {boolean} secretsOnly  match only secret / credential files
 * @param {{ realBase: string|undefined, walk: { left: number }, names: Map<string, string>, canonical: { left: number } }} call
 *   state shared by one call's targets: the session cwd's real path once
 *   resolved, the walk budget left, the canonical names computed so far, and
 *   the characters of non-ASCII names left to compute
 * @returns {boolean}
 */
function isProtectedPathValue(target, base, secretsOnly, call) {
  // The work spent on one target is bounded before anything else runs.
  if (_exceedsTargetBounds(target)) return true
  // On POSIX `\` is a name character that both passes read as a separator, so
  // a target holding one floors.
  if (sep === '/' && target.includes('\\')) return true
  // (1) LEXICAL floor — pre-#6851 behavior, authoritative on a hit (no fs cost).
  const resolvedLexical = resolve(base, target)
  // #8741 — the worktree carve-out is decided once, on the path as written. An
  // escaping relative path begins with `..` or is absolute, never `.claude`.
  const lexicalRel = relative(base, resolvedLexical)
  const carved = _insideClaudeWorktree(base, lexicalRel, target)
  if (_scanResolvedTarget(base, resolvedLexical, secretsOnly, carved, call)) return true
  // (2) #6851/#6921 SYMLINK floor — resolve the real base, then walk the RAW
  // target component-by-component (open(2) semantics) and re-scan. A resolution
  // error FAILS CLOSED (return true → force the prompt). Runs only on a
  // lexically-clean target (the common benign case), so the fs cost is a couple
  // of realpath/lstat walks per otherwise-auto-approved permission check.
  try {
    // Pass `base` DIRECTLY — never `resolve(base)`. `realpathDeepestAncestorSync`
    // REQUIRES an absolute path and THROWS on a relative one; that guard exists
    // precisely so a relative base can't be silently reframed against the SERVER
    // process cwd (`process.cwd()`) — the WRONG root (the floor must be anchored
    // on the SESSION's cwd). In normal operation `base` IS absolute (the session
    // cwd from the WS client / a worktree dir / the process.cwd() fallback), so
    // this is a no-op; a relative/malformed base hits the throw and FAILS CLOSED
    // (caught below → return true → force the prompt) instead of resolving
    // against process.cwd(). Wrapping in resolve() would defeat BOTH the guard
    // and the wrong-root framing it protects against.
    // Once per call: every target of one call shares the session cwd.
    if (call.realBase === undefined) call.realBase = realpathDeepestAncestorSync(base)
    const realBase = call.realBase
    // Pass the RAW `target` (its `..` intact) to the component walker, so a `..`
    // after a symlinked component climbs from the symlink's TARGET, not its
    // lexical parent. Do NOT pre-resolve() it — that would collapse the `..`.
    const realTarget = resolveTargetComponentwiseSync(realBase, target, call.walk)
    // The carve-out survives only when the resolved path IS the written one. The
    // written path held no symlink when `_insideClaudeWorktree` walked it, so
    // this differs only if the path changed between the two walks; then the
    // resolved target gets the full scan rather than an offset meant for another
    // path.
    const stillCarved = carved && relative(realBase, realTarget) === lexicalRel
    if (_scanResolvedTarget(realBase, realTarget, secretsOnly, stillCarved, call)) return true
    // Under the full floor, an existing target with more than one hard link floors.
    return !secretsOnly && _hasOtherHardLinks(realTarget)
  } catch {
    return true
  }
}

/**
 * #6794 — does this tool input target a protected path? Inspects EVERY present
 * {@link PROTECTED_PATH_INPUT_FIELDS} value (a benign `file_path` must not
 * shadow a protected `path`), resolves each against the session cwd (so
 * absolute paths, a leading `./`, and `..` traversal all normalize), then
 * tests the resolved path segment-by-segment. ANY protected field floors the
 * input. See {@link isProtectedPathValue} for the #6806 relative-vs-absolute
 * framing that decides which segments are scanned.
 *
 * #6805/#6828 — codex `apply_patch` carries its per-file targets in an ARRAY:
 * `input.changes` is `FileUpdateChange[] = { path, kind, diff }` (see
 * codex-app-server-session.js `_describeApproval`), with the top-level
 * `file_path` set to the approval's `grantRoot` — typically the benign repo
 * root. Scanning only the flat fields therefore let a member edit under
 * `.git/`/`.env*` escape the floor (and, with a persisted `{apply_patch,
 * allow}` rule from #6771, be durably auto-approved). Every array entry's
 * `path` is now checked with the same matcher — ANY protected member floors
 * the WHOLE request. A string-shaped `changes` (codex's legacy unified-diff
 * `item.patch` passthrough) carries no parseable paths and is skipped, same
 * as any other non-array field.
 *
 * A benign in-workspace write is never floored — a git worktree that itself
 * lives under a real `.claude/` dir writing to `packages/…` stays UNfloored
 * because a target under cwd is scanned relative to cwd (its own `.claude`
 * prefix excluded). But a `..`-traversal back UP into that same `.claude`
 * (`../../settings.local.json` → the real agent config) IS floored, because an
 * above-cwd target is scanned as its resolved ABSOLUTE path (#6806). See
 * {@link isProtectedPathValue} for the full reconciliation. A Claude Code
 * worktree BELOW cwd (`.claude/worktrees/<name>/…`) is a workspace too: its
 * ordinary files are not floored, its own config and secrets are (#8741,
 * {@link _insideClaudeWorktree}).
 *
 * Segment rules (a match on ANY segment floors the write; see
 * {@link canonicalName} for the forms segments are compared in):
 *   - a segment in {@link PROTECTED_DIR_SEGMENTS} (`.git` / `.claude` / `.vscode`)
 *   - a `.config` segment immediately followed by `git` (the XDG git-config dir)
 *   - a segment that is `.env` or starts with `.env.` (`.env` / `.env.local` / …)
 *
 * Returns false for any missing / non-string path field, so a command-shaped
 * tool (Bash, WebFetch) is never floored. Pure + side-effect-free (string ops
 * only — no regex, so the `.env.*` match can't be mangled by later edits).
 *
 * @param {object} input  the tool input
 * @param {string} [cwd]  the session cwd (falls back to process.cwd())
 * @returns {boolean}
 */
export function isProtectedPathTarget(input, cwd) {
  return _matchesFloor(input, cwd, false)
}

/**
 * #6803 — the READ floor: does this tool input target a known SECRET FILE
 * (env file or key material)? Same field-scanning as {@link isProtectedPathTarget}
 * (every present path field + `changes[]`, resolved against cwd) but matches
 * ONLY secret files — the config DIRS (.git/.claude/.vscode/.config/git) are a
 * WRITE concern and are deliberately NOT floored for reads, so a Read/Glob/Grep
 * of a config dir stays a normal, un-prompted operation. handlePermission uses
 * this for {@link SECRET_READ_FLOOR_TOOLS}; every other tool uses the full floor.
 * @param {object} input  the tool input
 * @param {string} [cwd]  the session cwd (falls back to process.cwd())
 * @returns {boolean}
 */
export function isSecretReadTarget(input, cwd) {
  return _matchesFloor(input, cwd, true)
}

/**
 * Shared floor matcher — inspects every present {@link PROTECTED_PATH_INPUT_FIELDS}
 * value AND every `changes[]` member path (codex apply_patch, #6805/#6828),
 * resolving each against the session cwd, and tests it with {@link isProtectedPathValue}.
 * `secretsOnly` selects the read floor (secret files) vs the full write floor
 * (config dirs + secret files). ANY protected field/member floors the input.
 * The call as a whole is bounded too: more than FLOOR_MAX_CALL_TARGETS targets,
 * FLOOR_MAX_CALL_COMPONENTS components or FLOOR_MAX_CALL_BYTES bytes across them,
 * more than FLOOR_MAX_CALL_WALK components walked, or more than
 * FLOOR_MAX_CALL_CANONICAL characters of distinct non-ASCII names compared,
 * floors it.
 * @param {object} input
 * @param {string} [cwd]
 * @param {boolean} secretsOnly
 * @returns {boolean}
 */
function _newCall(statFn) {
  return {
    realBase: undefined,
    configRoot: undefined,
    walk: { left: FLOOR_MAX_CALL_WALK },
    idBudget: { left: FLOOR_MAX_CALL_IDENTITY },
    names: new Map(),
    canonical: { left: FLOOR_MAX_CALL_CANONICAL },
    ids: new Map(),
    statFn,
  }
}

function _matchesFloor(input, cwd, secretsOnly) {
  if (!input || typeof input !== 'object') return false
  const base = (typeof cwd === 'string' && cwd.length > 0) ? cwd : process.cwd()
  const targets = []
  for (const field of PROTECTED_PATH_INPUT_FIELDS) {
    if (typeof input[field] !== 'string' || input[field].length === 0) continue
    targets.push(input[field])
  }
  // #6805/#6828 — the array-shaped per-file targets (codex apply_patch). Every
  // member counts toward the call's target budget, whatever it holds, so the
  // array is never enumerated past the budget.
  if (Array.isArray(input.changes)) {
    if (targets.length + input.changes.length > FLOOR_MAX_CALL_TARGETS) return true
    for (const changePath of collectChangeTargets(input.changes).paths) targets.push(changePath)
    if (targets.length > FLOOR_MAX_CALL_TARGETS) return true
  }
  // A target that starts with `~` is judged as written and as the home path the
  // tools expand it to.
  for (const target of [...targets]) {
    const expanded = _homeExpanded(target)
    if (expanded !== null) targets.push(expanded)
  }
  // The call's component and byte budgets, checked before any target is resolved.
  let components = 0
  let bytes = 0
  for (const target of targets) {
    components += _componentCount(target, FLOOR_MAX_CALL_COMPONENTS - components)
    if (components > FLOOR_MAX_CALL_COMPONENTS) return true
    bytes += Buffer.byteLength(target, 'utf8')
    if (bytes > FLOOR_MAX_CALL_BYTES) return true
  }
  const call = _newCall()
  for (const target of targets) {
    if (isProtectedPathValue(target, base, secretsOnly, call)) return true
  }
  return false
}

// ---------------------------------------------------------------------------
// #7978 — Grep's FILE-SELECTING `glob` field.
//
// The path fields above say WHERE a Grep searches; `glob` says WHICH FILES in
// there it reads, and it is the stronger of the two. Every Grep implementation
// Chroxy fronts runs ripgrep, and an include glob OVERRIDES ripgrep's ignore
// rules: `rg --glob=.env -e X -- .` reads a gitignored `.env`, and so do `*`,
// `**`, `sub/*`, `.e?v` and `*env*`. Claude Code's own Grep always passes
// `--hidden`, so ripgrep's hidden-file filter is no barrier there; `.gitignore`
// is the only one, and a glob walks straight through it. `*.json` is the
// ordinary case, not the exotic one: it reads the `.claude/settings.local.json`
// that Claude Code gitignores by default. Measured with ripgrep 15.2.0.
//
// Scanning only `path` therefore let `Grep({path: '.', glob: '.env'})` read
// secrets while the floor answered "not floored", and a lenient mode then
// auto-approved it.
//
// WHAT FLOORS. First, anything outside a small grammar floors unanalyzed:
// ASCII letters, digits, `. _ - / !`, whitespace, `*`, `**`, `?`, and `{a,b}`
// groups that hold at least one comma. A class, an escape, a single-alternative
// or empty brace, or any non-ASCII character floors (GLOB_FLOOR_ANALYZABLE
// says why). A glob inside the grammar is taken apart the way ripgrep takes it
// (a pattern without a `/` matches a basename at any depth) and intersected with
// TEMPLATES built from the floor's own name sets above. It floors when it can
// match:
//   (a) an EXACT secret path, however it gets there: `.env`, SECRET_FILE_EXACT,
//       the CREDENTIAL_CONFIG_SEQUENCES, `.claude/settings{,.local}.json`, plus
//       the common real-world names in the two witness lists below. `*`, `**`,
//       `sub/*`, `*.json` and `*test*` all floor here;
//   (b) a member of a secret FAMILY — `.env.<tail>`, `<stem><secret ext>`,
//       `.claude/settings<mid>.json` — PROVIDED at least one character of the
//       family's defining part (`.env`, the extension, the settings skeleton) is
//       matched by something other than `*`/`**`. `.e?v.*`, `.env.????`,
//       `?.pem` and `*v.*` floor here.
//
// THE ONE ACCEPTED RESIDUAL, stated because (b) is where it lives. `*.ts` can
// match `.env.ts`, a name the floor counts as a secret. It does so only by
// letting `*` swallow the whole of `.env`, so it does not floor: a strictly
// sound rule would floor every extension filter (`*.ts`, `*.py`) and prompt on
// nearly every globbed Grep in a lenient mode. What still gets through is an
// extension or stem filter aimed at a GITIGNORED secret whose name is none of
// the witnesses — `*.ts` reading a gitignored `.env.ts`. The witness lists
// exist to keep that set to unusual names. The same mechanism applies to a
// DIRECTORY: `{*.d,*.conf}` can re-include a gitignored `.env.d/` and read its
// `app.conf`, because `*` swallowed the `.env`.
//
// NOT COVERED, and not this field's job: a Grep with no glob reads every file
// the ignore rules let through, secrets included when they are not gitignored.
// That is the directory-grep limit of a path floor, unchanged here. Grep's
// `type` field is not inspected because ripgrep's type filters RESPECT
// `.gitignore` (measured: `-t sh` does not read a gitignored `.env`, though the
// `sh` type lists it), so they select nothing a plain Grep does not. Glob's
// `pattern` is not inspected either: it returns names, never contents.

/**
 * Tools whose input carries a file-selecting `glob` the floor inspects. The
 * shell hook's negative pre-filter keys on these NAMES (a `"Grep"` payload must
 * reach the daemon even with no path field) — tests/permission-hook-floor.test.js
 * asserts the hook matches every member.
 */
export const GLOB_SELECTOR_FLOOR_TOOLS = new Set(['Grep'])

// Common real-world secret names that only a (b)-exempt glob — one that
// constrains the tail or the stem, not the defining part — could otherwise
// reach. Each must be a secret by the floor's OWN predicate (asserted in
// tests/permission-floor-grep-glob.test.js), so this list can only ever add
// floors to names the floor already protects; it cannot widen what counts as a
// secret. Missing a name here reopens only the residual described above.
const ENV_TAIL_WITNESSES = [
  'local', 'development', 'production', 'test', 'staging', 'dev', 'prod',
  'example', 'sample', 'ci', 'qa', 'uat', 'preview', 'backup', 'bak', 'old',
  'secret', 'secrets', 'docker', 'development.local', 'production.local', 'test.local',
]
const KEY_STEM_WITNESSES = ['server', 'private', 'privkey', 'key', 'cert', 'fullchain', 'tls', 'client', 'ca', 'id']

/**
 * The floor's secret-name sets, read-only, so tests can derive their corpus
 * from the floor instead of restating it (tests/permission-floor-grep-glob.test.js).
 */
export const FLOOR_SECRET_NAMES = Object.freeze({
  envName: ENV_FILE_NAME,
  envPrefix: ENV_FILE_PREFIX,
  exact: Object.freeze([...SECRET_FILE_EXACT]),
  extensions: Object.freeze([...SECRET_FILE_EXTENSIONS]),
  credentialConfigPaths: Object.freeze(CREDENTIAL_CONFIG_SEQUENCES.map((sequence) => sequence.join('/'))),
  claudeSettings: Object.freeze({ dir: CLAUDE_SETTINGS_DIR, prefix: CLAUDE_SETTINGS_PREFIX, suffix: CLAUDE_SETTINGS_SUFFIX }),
  envTailWitnesses: Object.freeze([...ENV_TAIL_WITNESSES]),
  keyStemWitnesses: Object.freeze([...KEY_STEM_WITNESSES]),
})

// Bounds on the analysis. Past any one the glob FLOORS (fail closed): a
// pathological glob is not something to analyze at length on the hot path.
// An ordinary glob visits ~10K search states (~1ms); the largest legitimate
// shapes the caps allow visit ~450K (~9ms). A crafted glob can still multiply
// states — `(**q)` repeated 330 times visited 5.8M (71ms, synchronous on the
// daemon's event loop) — so one Grep call gets a shared STATE budget, and
// running out of it floors (PR #7980 review).
const GLOB_FLOOR_MAX_LENGTH = 1024
const GLOB_FLOOR_MAX_ALTERNATIVES = 64
const GLOB_FLOOR_MAX_EXPANDED_LENGTH = 4096
export const GLOB_FLOOR_MAX_STATES = 1_000_000

let _globFloorTemplates = null
let _globFloorTemplatesRootRelative = null

/**
 * The templates a Grep glob is intersected with, built once from the floor's
 * own sets. A template is a list of elements over a lowercased path:
 *   { kind: 'lit', ch, core }  one fixed character (`core`: part of a family's
 *                               defining text, see (b) above)
 *   { kind: 'one' }            exactly one non-`/` character
 *   { kind: 'star', slash }    any run of characters (`/` too when `slash`)
 * Every template also gets an any-directory-prefix variant, because a secret can
 * sit at any depth under the searched root.
 * `rootRelative` adds the `settings*.json` names bare (not behind `.claude/`),
 * for a search that reaches a configured Claude config directory whose name is
 * not `.claude` (see {@link _configRootRule}).
 * @param {boolean} [rootRelative]
 * @returns {{ elems: object[], requireCore: boolean }[]}
 */
function globFloorTemplates(rootRelative = false) {
  const cached = rootRelative ? _globFloorTemplatesRootRelative : _globFloorTemplates
  if (cached) return cached
  const lit = (text, core) => [...text].map((ch) => ({ kind: 'lit', ch, core }))
  const oneOrMore = [{ kind: 'one' }, { kind: 'star', slash: false }]
  const base = []
  const exact = (path) => base.push({ elems: lit(path, false), requireCore: false })

  exact(ENV_FILE_NAME)
  for (const name of SECRET_FILE_EXACT) exact(name)
  for (const sequence of CREDENTIAL_CONFIG_SEQUENCES) exact(sequence.join('/'))
  for (const name of ['', '.local']) {
    exact(`${CLAUDE_SETTINGS_DIR}/${CLAUDE_SETTINGS_PREFIX}${name}${CLAUDE_SETTINGS_SUFFIX}`)
  }
  for (const tail of ENV_TAIL_WITNESSES) exact(ENV_FILE_PREFIX + tail)
  for (const stem of KEY_STEM_WITNESSES) {
    for (const ext of SECRET_FILE_EXTENSIONS) exact(stem + ext)
  }

  // Families. The `.` that ends ENV_FILE_PREFIX is a separator, not part of the
  // env-ness, so it is NOT core — otherwise `*.ts` would spell it and floor.
  base.push({
    elems: [...lit(ENV_FILE_NAME, true), ...lit('.', false), ...oneOrMore],
    requireCore: true,
  })
  for (const ext of SECRET_FILE_EXTENSIONS) {
    base.push({ elems: [...oneOrMore, ...lit(ext, true)], requireCore: true })
  }
  base.push({
    elems: [
      ...lit(`${CLAUDE_SETTINGS_DIR}/${CLAUDE_SETTINGS_PREFIX}`, true),
      { kind: 'star', slash: false },
      ...lit(CLAUDE_SETTINGS_SUFFIX, true),
    ],
    requireCore: true,
  })

  if (rootRelative) {
    for (const name of ['', '.local']) exact(`${CLAUDE_SETTINGS_PREFIX}${name}${CLAUDE_SETTINGS_SUFFIX}`)
    base.push({
      elems: [...lit(CLAUDE_SETTINGS_PREFIX, true), { kind: 'star', slash: false }, ...lit(CLAUDE_SETTINGS_SUFFIX, true)],
      requireCore: true,
    })
  }

  const anyDirectory = [{ kind: 'star', slash: true }, { kind: 'lit', ch: '/', core: false }]
  const built = base.flatMap((t) => [t, { elems: [...anyDirectory, ...t.elems], requireCore: t.requireCore }])
  if (rootRelative) _globFloorTemplatesRootRelative = built
  else _globFloorTemplates = built
  return built
}

// The only characters the analysis models (PR #7980 review). Anything else in a
// glob — a `[...]` class, a `\` escape, any non-ASCII character
// (ripgrep trims trailing Unicode whitespace such as U+0085 that `\s` does not
// match) — FLOORS without analysis. Four independent mismatches with ripgrep's
// globset were found in exactly those constructs (a class matching `/`, `\`
// being literal inside a class, chained ranges, a `,` inside a class inside a
// brace group), so the parser does not try to be globset: it recognizes a small
// grammar and refuses the rest. The ordinary filters (`*.ts`, `*.{ts,tsx}`,
// `src/**/*.py`) are all inside it.
// A `!` past the first character is a literal to ripgrep (only a LEADING `!`
// negates, and classes are excluded), so it is kept.
const GLOB_FLOOR_ANALYZABLE = /^[A-Za-z0-9._/*?{},!\- \t\n\r\v\f]*$/
// Claude Code passes each whitespace/comma piece as its own --glob; past this
// many pieces the call floors rather than analyze each one.
const GLOB_FLOOR_MAX_PIECES = 32

/**
 * Expand `{a,b}` alternatives (nested too). Every `{` must close and hold at
 * least one top-level comma: ripgrep treats `{x}` and `{}` as a real
 * alternation (`{.env}` reads `.env`), so a brace this function cannot expand
 * is not "literal text" — the caller floors it. Returns null for an unmatched
 * or comma-less brace, a stray `}`, or past {@link GLOB_FLOOR_MAX_ALTERNATIVES}.
 * Runs only on {@link GLOB_FLOOR_ANALYZABLE} input, so there is no `[` or `\`
 * that could hide a brace or a comma.
 * @param {string} glob
 * @returns {string[] | null}
 */
function expandGlobBraces(glob) {
  const open = glob.indexOf('{')
  if (open === -1) return glob.includes('}') ? null : [glob]
  if (glob.slice(0, open).includes('}')) return null
  let depth = 0
  const commas = []
  let close = -1
  for (let i = open; i < glob.length; i++) {
    const ch = glob[i]
    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) { close = i; break }
    } else if (ch === ',' && depth === 1) commas.push(i)
  }
  if (close === -1 || commas.length === 0) return null
  const head = glob.slice(0, open)
  const tail = glob.slice(close + 1)
  const bounds = [open, ...commas, close]
  const out = []
  for (let k = 0; k < bounds.length - 1; k++) {
    const expanded = expandGlobBraces(head + glob.slice(bounds[k] + 1, bounds[k + 1]) + tail)
    if (expanded === null) return null
    out.push(...expanded)
    if (out.length > GLOB_FLOOR_MAX_ALTERNATIVES) return null
  }
  return out
}

/**
 * Tokenize one brace-free alternative of an analyzable glob: `*`, `**`, `?`
 * and literals. `**` anywhere is a cross-directory wildcard and swallows a
 * following `/` (so `a/**\/b` still matches `a/b`); treating a non-segment `**`
 * that way only ever admits more, i.e. floors more.
 * @param {string} glob
 * @returns {object[]}
 */
function tokenizeGlob(glob) {
  const tokens = []
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i]
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        i++
        while (glob[i + 1] === '*') i++
        if (glob[i + 1] === '/') i++
        // `**/**/` matches exactly what `**/` does; collapsing the run keeps a
        // 330-deep repetition from costing 20ms of search (PR #7980 review).
        if (tokens.length === 0 || tokens[tokens.length - 1].kind !== 'globstar') tokens.push({ kind: 'globstar' })
      } else {
        tokens.push({ kind: 'star' })
      }
    } else if (ch === '?') {
      tokens.push({ kind: 'any' })
    } else {
      tokens.push({ kind: 'lit', ch })
    }
  }
  return tokens
}

/**
 * Can glob token `tok` consume the (lowercase) template character `ch`? The
 * floor lowercases names, so a literal admits `ch` when it lowercases to it.
 */
function _tokenAdmits(tok, ch) {
  switch (tok.kind) {
    case 'lit': return tok.ch.toLowerCase() === ch
    case 'any': case 'star': return ch !== '/'
    case 'globstar': return true
    default: return true
  }
}

/**
 * Is there a string that both the glob `tokens` and template `t` match — and,
 * when `t.requireCore`, one where some `core` character is consumed by a token
 * other than `*`/`**`? A search over (glob position, template position, core
 * seen) — at most (|tokens|+1) x (|template|+1) x 2 states. Every state visited
 * is charged to `budget`; past it the answer is null, which the caller floors.
 * @returns {boolean | null}
 */
function _globMatchesTemplate(tokens, t, budget) {
  const elems = t.elems
  const G = tokens.length
  const T = elems.length
  const seen = new Uint8Array((G + 1) * (T + 1) * 2)
  const stack = [0, 0, 0]
  while (stack.length > 0) {
    const core = stack.pop()
    const ti = stack.pop()
    const gi = stack.pop()
    const key = (gi * (T + 1) + ti) * 2 + core
    if (seen[key]) continue
    seen[key] = 1
    if (--budget.left < 0) return null
    if (gi === G && ti === T && (core === 1 || !t.requireCore)) return true
    const g = gi < G ? tokens[gi] : null
    const e = ti < T ? elems[ti] : null
    const gRepeats = g !== null && (g.kind === 'star' || g.kind === 'globstar')
    // A wildcard on either side may match nothing.
    if (gRepeats) stack.push(gi + 1, ti, core)
    if (e !== null && e.kind === 'star') stack.push(gi, ti + 1, core)
    if (g === null || e === null) continue
    // Or both consume one character.
    let joint
    if (e.kind === 'lit') joint = _tokenAdmits(g, e.ch)
    else if (e.kind === 'star' && e.slash) joint = true
    else joint = g.kind !== 'lit' || g.ch !== '/'
    if (!joint) continue
    const nextCore = (core === 1 || (e.kind === 'lit' && e.core && !gRepeats)) ? 1 : 0
    stack.push(gRepeats ? gi : gi + 1, e.kind === 'star' ? ti : ti + 1, nextCore)
  }
  return false
}

/**
 * #7978 — can a single ripgrep glob select a secret file? See the section
 * comment above for exactly what floors and the one accepted residual. Trailing
 * ASCII whitespace is trimmed, as ripgrep trims it; LEADING whitespace is kept,
 * because ripgrep keeps it (` !x` is a literal include, not an exclusion). A
 * leading `!` only excludes, so it never floors. Outside
 * {@link GLOB_FLOOR_ANALYZABLE}, with a brace that does not expand, past a size
 * cap, or once `budget` runs out, the glob floors without a full analysis.
 * @param {string} glob
 * @param {{ left: number }} [budget]  search states left; shared across one Grep call
 * @param {boolean} [rootRelative]  also match bare `settings*.json` (see {@link globFloorTemplates})
 * @returns {boolean}
 */
export function globSelectsSecret(glob, budget = { left: GLOB_FLOOR_MAX_STATES }, rootRelative = false) {
  if (typeof glob !== 'string') return true
  if (glob.length > GLOB_FLOOR_MAX_LENGTH) return true
  const trimmed = glob.replace(/[ \t\n\r\v\f]+$/, '')
  if (trimmed.length === 0) return false
  if (trimmed.startsWith('!')) return false
  if (!GLOB_FLOOR_ANALYZABLE.test(trimmed)) return true
  const alternatives = expandGlobBraces(trimmed)
  if (alternatives === null) return true
  if (alternatives.reduce((sum, alt) => sum + alt.length, 0) > GLOB_FLOOR_MAX_EXPANDED_LENGTH) return true
  const templates = globFloorTemplates(rootRelative)
  for (let alt of alternatives) {
    // Anchors: ripgrep roots a leading `/` at the search root, and `./` names
    // the same place. Both only narrow where a match can sit; drop them.
    while (alt.startsWith('/') || alt.startsWith('./')) alt = alt.startsWith('/') ? alt.slice(1) : alt.slice(2)
    // A trailing `/` means "directories only", and ripgrep drops it BEFORE it
    // decides whether the glob is anchored: `.env/` behaves as `**/.env` and
    // re-includes a gitignored `.env/` directory for another piece to read
    // from (PR #7980 review). Drop it here too, before the same decision.
    while (alt.endsWith('/')) alt = alt.slice(0, -1)
    if (alt.length === 0) continue
    const tokens = tokenizeGlob(alt)
    // Without a `/`, ripgrep matches the basename at any depth: try the glob
    // both against a top-level name and behind an arbitrary directory.
    const variants = alt.includes('/')
      ? [tokens]
      : [tokens, [{ kind: 'globstar' }, { kind: 'lit', ch: '/' }, ...tokens]]
    for (const variant of variants) {
      for (const t of templates) {
        const hit = _globMatchesTemplate(variant, t, budget)
        if (hit !== false) return true
      }
    }
  }
  return false
}

/**
 * #7978 — do a Grep input's `glob` values select a secret? Claude Code splits
 * the field on whitespace and then on commas (unless the piece holds a `{...}`
 * group) and passes each piece as its own `--glob`; the BYOK executor passes
 * the whole string as ONE `--glob`. Both readings are checked, and either one
 * flooring floors the input. A `glob` that is present but not a string floors:
 * the floor cannot say what an executor would make of it. So does one too long
 * to split, or one that splits into more than {@link GLOB_FLOOR_MAX_PIECES}.
 * @param {object} input
 * @returns {boolean}
 */
function grepGlobFloored(input, rootRelative) {
  const glob = input.glob
  if (glob === undefined || glob === null) return false
  if (typeof glob !== 'string') return true
  if (glob.length > GLOB_FLOOR_MAX_LENGTH) return true
  const readings = new Set([glob])
  for (const piece of glob.split(/\s+/)) {
    if (piece.includes('{') && piece.includes('}')) readings.add(piece)
    else for (const part of piece.split(',')) readings.add(part)
    if (readings.size > GLOB_FLOOR_MAX_PIECES) return true
  }
  const budget = { left: GLOB_FLOOR_MAX_STATES }
  for (const reading of readings) {
    if (globSelectsSecret(reading, budget, rootRelative)) return true
  }
  return false
}
/**
 * #7004 — the floor decision for ONE (tool, input) pair: the tool-aware choice
 * between the read floor and the full write floor, plus the predicate itself.
 * This is the WHOLE floor semantic in one call, so both pipelines can share it
 * verbatim instead of re-deriving "which floor applies to which tool":
 *
 *   - {@link SECRET_READ_FLOOR_TOOLS} (Read / Glob / Grep — non-mutating) are
 *     floored ONLY on secret + credential files ({@link isSecretReadTarget});
 *     reading a config dir stays benign and un-prompted. The one addition is a
 *     Grep ROOTED at a directory holding those files, which floors unless an
 *     include glob narrows it (see {@link CREDENTIAL_CONFIG_DIRS}).
 *   - EVERY other tool (the mutating ones, and any future/unknown tool) gets the
 *     full config-dir + secret floor ({@link isProtectedPathTarget}) — defaulting
 *     the unknown case to the STRONGER floor is fail-safe.
 *
 * A `true` return means "must not be silently auto-approved" — it forces the
 * interactive PROMPT. It is never a deny: the floor only ever removes a
 * short-circuit, so a false positive costs one prompt, never access.
 *
 * @param {string} toolName  the tool requesting permission
 * @param {object} input     the tool input
 * @param {string} [cwd]     the session cwd (the floor's resolution base)
 * @returns {boolean} true when the target is floored (prompt required)
 */
export function isFlooredTarget(toolName, input, cwd) {
  // A patch whose change list is missing, malformed or empty names no paths the
  // floor can judge, so it always prompts.
  if (toolName === 'apply_patch' && !_hasCompleteChangeList(input)) return true
  if (!SECRET_READ_FLOOR_TOOLS.has(toolName)) return isProtectedPathTarget(input, cwd)
  if (isSecretReadTarget(input, cwd)) return true
  if (SEARCH_ROOT_TOOLS.has(toolName) && _searchRootFloored(toolName, input, cwd)) return true
  // #7978 — Grep's `glob` picks WHICH files it reads, overriding .gitignore.
  if (!GLOB_SELECTOR_FLOOR_TOOLS.has(toolName) || input === null || typeof input !== 'object') return false
  const reach = _searchReachToConfigRoot(input, cwd)
  if (grepGlobFloored(input, reach.near)) return true
  // No glob narrowing the search: a recursive Grep from the configured root, or
  // from a directory above it, reads the settings files inside it.
  return reach.covers && !globNarrowsSearch(input.glob)
}

/**
 * Is every target of a file tool call inside the session's working directory?
 * `acceptEdits` approves a file tool without a prompt only when this holds (and
 * the floor does not apply); anything outside prompts. One predicate for both
 * pipelines: `permission-manager.js` asks it in process, and the hook asks it
 * through `POST /permission-floor` (see `evaluateHookFloorRequest`).
 *
 * The targets are every present {@link PROTECTED_PATH_INPUT_FIELDS} value and
 * every `changes[]` path and rename destination; for a Grep or Glob, the
 * directory it searches from (its `path`, or the cwd) plus any other path field.
 * Each must be inside the cwd both as written (`..` and absolute paths resolved
 * against the cwd) and as the filesystem resolves it, following each symlink
 * component by component as open(2) does; the cwd may match in any of its real
 * spellings. A Glob `pattern` or Grep `glob` is judged by its path segments
 * after brace expansion: a `..` segment, a leading `~`, or a fixed leading
 * part (absolute, or relative to the search root) that does not resolve inside
 * the cwd can reach outside it, so it is not inside.
 *
 * Answers false (prompt) whenever it cannot say: no usable cwd, no target, a
 * present path field that is not a string, a target that starts with `~` or
 * holds `$` / `%` variable syntax (the tool, not this check, would expand it),
 * a malformed or incomplete change list, a call over the floor's size limits,
 * or any resolution error.
 * @param {string} toolName
 * @param {object} input
 * @param {string} cwd  the session cwd (absolute)
 * @returns {boolean}
 */
export function isInsideSessionScope(toolName, input, cwd) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return false
  if (typeof cwd !== 'string' || cwd.length === 0 || !isAbsolute(cwd)) return false
  for (const field of PROTECTED_PATH_INPUT_FIELDS) {
    const value = input[field]
    if (value !== undefined && value !== null && typeof value !== 'string') return false
  }
  let targets
  let selectors = []
  if (SEARCH_ROOT_TOOLS.has(toolName)) {
    targets = _searchTargets(input)
    if (targets === null) return false
    selectors = (toolName === 'Glob' ? [input.pattern, input.glob] : [input.glob]).filter((sel) => sel !== undefined && sel !== null)
    if (selectors.some((sel) => typeof sel !== 'string')) return false
  } else {
    targets = []
    for (const field of PROTECTED_PATH_INPUT_FIELDS) {
      if (typeof input[field] === 'string' && input[field].length > 0) targets.push(input[field])
    }
    if (input.changes !== undefined) {
      if (!Array.isArray(input.changes) || input.changes.length + targets.length > FLOOR_MAX_CALL_TARGETS) return false
      const { complete, paths } = collectChangeTargets(input.changes)
      if (!complete) return false
      targets.push(...paths)
    }
  }
  if (targets.length === 0 || targets.length > FLOOR_MAX_CALL_TARGETS) return false
  let bytes = 0
  for (const target of targets) {
    if (typeof target !== 'string' || _exceedsTargetBounds(target)) return false
    if (target.startsWith('~') || SCOPE_VARIABLE_SYNTAX.test(target)) return false
    bytes += Buffer.byteLength(target, 'utf8')
    if (bytes > FLOOR_MAX_CALL_BYTES) return false
  }
  // The cwd as written and in every real spelling the filesystem has for it:
  // resolved through its deepest existing ancestor, as the floor resolves it
  // (which keeps a Windows 8.3 short name), and `realpathSync.native`, which
  // expands one. A target is inside when it is under any of them.
  const resolvedBase = resolve(cwd)
  const walk = { left: FLOOR_MAX_CALL_WALK }
  try {
    const realBase = realpathDeepestAncestorSync(resolvedBase)
    const spellings = [resolvedBase, realBase]
    try { spellings.push(realpathSync.native(resolvedBase)) } catch { /* a cwd not created yet has no other spelling */ }
    const underCwd = (p) => spellings.some((b) => isPathWithin(p, b))
    const inScope = (target) => {
      // On POSIX `\` is a name character the floor reads as a separator; a
      // target holding one is not judged.
      if (sep === '/' && target.includes('\\')) return false
      return underCwd(resolve(resolvedBase, target)) && underCwd(resolveTargetComponentwiseSync(realBase, target, walk))
    }
    if (!targets.every(inScope)) return false
    const searchRoot = SEARCH_ROOT_TOOLS.has(toolName) ? effectiveSearchRoot(input) : '.'
    return selectors.every((sel) => _selectorStaysInScope(sel, searchRoot, inScope))
  } catch {
    return false
  }
}

// `$NAME`, `${NAME}` and `%NAME%`: variable syntax a tool or shell could expand
// to a path this check never sees.
const SCOPE_VARIABLE_SYNTAX = /\$(\{|[A-Za-z_])|%[A-Za-z_][A-Za-z0-9_]*%/

/**
 * Does a Glob `pattern` / Grep `glob` stay inside the session directory?
 * Judged per brace alternative and per path segment: a `..` segment, a leading
 * `~`, variable syntax, or a fixed leading part (the segments before the first
 * wildcard, taken from the filesystem root for an absolute alternative and from
 * `searchRoot` for a relative one) that `inScope` rejects once resolved, can
 * select outside. A name that merely contains `..` (`release..notes.txt`) is an
 * ordinary name. A brace this cannot expand, and on POSIX any `\\` (an escape
 * can spell `..`), fail closed.
 * @param {string} selector
 * @param {string} searchRoot  the call's search root, as `effectiveSearchRoot` reads it
 * @param {(target: string) => boolean} inScope
 * @returns {boolean}
 */
function _selectorStaysInScope(selector, searchRoot, inScope) {
  if (selector.length > GLOB_FLOOR_MAX_LENGTH || SCOPE_VARIABLE_SYNTAX.test(selector)) return false
  if (sep === '/' && selector.includes('\\')) return false
  const alternatives = expandGlobBraces(selector)
  if (alternatives === null) return false
  for (const alternative of alternatives) {
    const alt = alternative.trimStart()
    if (alt.startsWith('~')) return false
    const segments = alt.split(sep === '/' ? '/' : /[/\\]/)
    if (segments.some((seg) => seg === '..')) return false
    const absolute = isAbsolute(alt) || /^[/\\]/.test(alt) || /^[A-Za-z]:/.test(alt)
    // The fixed leading part: every segment before the first wildcard. It is
    // resolved like any target (symlinks followed), from the filesystem root
    // for an absolute alternative and from the search root for a relative one.
    const fixed = []
    for (const seg of segments) {
      if (/[*?[\]{}]/.test(seg)) break
      fixed.push(seg)
    }
    if (absolute) {
      if (!inScope(fixed.join('/') || '/')) return false
    } else if (fixed.some((seg) => seg.length > 0)) {
      // Joined without collapsing: `join` would fold `link/..` before the
      // component walk, judging the prefix from where the root is written
      // rather than the directory it names on disk.
      if (!inScope([searchRoot, ...fixed].join('/'))) return false
    }
  }
  return true
}

/**
 * Does a patch input carry a non-empty, well-formed `changes` array?
 * @param {object} input
 * @returns {boolean}
 */
function _hasCompleteChangeList(input) {
  if (input === null || typeof input !== 'object') return false
  if (!Array.isArray(input.changes) || input.changes.length === 0) return false
  return collectChangeTargets(input.changes).complete
}

/**
 * Can the Grep `glob` provably not select a `.key` file? True only when it has
 * at least one piece and every piece (judged alone, under each reading of the field,
 * see {@link grepGlobFloored}) is inside the analysable grammar and ends in a fixed
 * extension other than `key`: `*.js`, `src/**\/*.{js,ts}`. Anything else is
 * treated as able to select one, including `*`, `**`, `sessions/123*`,
 * `sessions/**`, `**\/*.key`, a class or escape, a directory (trailing `/`), and
 * a glob that only excludes. Case-insensitive on the extension.
 * @param {unknown} glob
 * @returns {boolean}
 */
function globAvoidsKeyFiles(glob) {
  return globAvoidsExtensions(glob, KEY_FILE_EXTENSIONS)
}

const KEY_FILE_EXTENSIONS = new Set(['key'])

/**
 * Can the Grep `glob` provably not select a file with one of `banned`
 * extensions (lowercase, without the dot)? The rule {@link globAvoidsKeyFiles}
 * describes, for any set of extensions.
 * @param {unknown} glob
 * @param {Set<string>} banned
 * @returns {boolean}
 */
function globAvoidsExtensions(glob, banned) {
  if (typeof glob !== 'string' || glob.length === 0 || glob.length > GLOB_FLOOR_MAX_LENGTH) return false
  // Any `!` can turn a piece into an exclusion under one reading of the field
  // and leave it an include under another, so none can be reasoned about.
  if (glob.includes('!')) return false
  const readings = new Set([glob])
  for (const piece of glob.split(/\s+/)) {
    if (piece.includes('{') && piece.includes('}')) readings.add(piece)
    else for (const part of piece.split(',')) readings.add(part)
    if (readings.size > GLOB_FLOOR_MAX_PIECES) return false
  }
  let judged = 0
  for (const reading of readings) {
    const trimmed = reading.replace(/[ \t\n\r\v\f]+$/, '')
    // Nothing is passed to ripgrep for an empty piece; each real one is judged alone.
    if (trimmed.length === 0) continue
    if (!GLOB_FLOOR_ANALYZABLE.test(trimmed)) return false
    const alternatives = expandGlobBraces(trimmed)
    if (alternatives === null) return false
    if (alternatives.reduce((sum, alt) => sum + alt.length, 0) > GLOB_FLOOR_MAX_EXPANDED_LENGTH) return false
    for (const alt of alternatives) {
      const last = alt.slice(alt.lastIndexOf('/') + 1)
      const dot = last.lastIndexOf('.')
      const ext = dot === -1 ? '' : last.slice(dot + 1)
      if (ext.length === 0 || /[*?]/.test(ext) || banned.has(ext.toLowerCase())) return false
    }
    judged++
  }
  return judged > 0
}

export const SEARCH_ROOT_TOOLS = new Set(['Grep', 'Glob'])

/**
 * The directory a Grep / Glob call searches from, as the executor reads it: its
 * `path`, or the session cwd (`'.'`) when `path` is absent, null or empty. Other fields
 * never stand in for it. Returns null when `path` is present but not a usable
 * string, so the caller fails closed.
 * @param {object} input
 * @returns {string|null}
 */
export function effectiveSearchRoot(input) {
  const value = input?.path
  if (value === undefined || value === null || value === '') return '.'
  return typeof value === 'string' && value.length > 0 ? value : null
}

/**
 * The paths to judge for a search call: its effective root, plus any other flat
 * path field it carries (which may add checks, never replace the root).
 * Returns null when the root is unusable.
 * @param {object} input
 * @returns {string[]|null}
 */
function _searchTargets(input) {
  const root = effectiveSearchRoot(input)
  if (root === null) return null
  const targets = [root]
  for (const f of PROTECTED_PATH_INPUT_FIELDS) {
    if (f !== 'path' && typeof input[f] === 'string' && input[f].length > 0) targets.push(input[f])
  }
  // A `~` target is judged as written and as the home path it expands to.
  for (const target of [...targets]) {
    const expanded = _homeExpanded(target)
    if (expanded !== null) targets.push(expanded)
  }
  return targets
}

// The directories that hold the read-floored credential files, derived from
// the same tables the read floor matches: the parent of each
// CREDENTIAL_CONFIG_SEQUENCES entry (`.git`, `.config/git`) and the directory
// of the `settings*.json` rule (`.claude`). A recursive search rooted at one of
// them reads those files. Searches rooted ABOVE one are deliberately not judged
// here: an ordinary project-root search is above `.claude`, and a search with
// no `glob` already reads whatever the ignore rules let through (the documented
// directory-search limit), so judging ancestors would prompt on every search.
export const CREDENTIAL_CONFIG_DIRS = Object.freeze([
  ...CREDENTIAL_CONFIG_SEQUENCES.map((sequence) => sequence.slice(0, -1)),
  [CLAUDE_SETTINGS_DIR],
].filter((dir, i, all) => all.findIndex((d) => d.join('/') === dir.join('/')) === i))

/**
 * Is the absolute `resolved` itself one of the {@link CREDENTIAL_CONFIG_DIRS}
 * (its last path names, in the lowercased or canonical spelling)? A name that
 * cannot be canonicalised floors, and so does an 8.3 short name in the last
 * positions (a root that is the cwd itself has no relative segments for the
 * read floor's target scan to see).
 * @param {string} resolved
 * @param {object} call
 * @returns {boolean}
 */
function _isCredentialConfigDir(resolved, call) {
  const pieces = resolved.split(/[/\\]+/).filter((s) => s.length > 0 && s !== '..').map(segmentName)
  const longest = Math.max(...CREDENTIAL_CONFIG_DIRS.map((d) => d.length))
  const tail = pieces.slice(-longest)
  if (tail.some((name) => SHORT_NAME_SEGMENT.test(name))) return true
  const canonical = []
  for (const name of tail) {
    const form = _canonicalNameIn(name, call)
    if (form === null) return true
    canonical.push(form)
  }
  const lowered = tail.map((name) => name.toLowerCase())
  return CREDENTIAL_CONFIG_DIRS.some((dir) =>
    [lowered, canonical].some((names) => names.length >= dir.length &&
      dir.every((name, k) => names[names.length - dir.length + k] === name)))
}

/**
 * Where a Grep / Glob searches, against the inbox socket, sessions and
 * credential-config-directory rules.
 * A call with no path field searches from the session cwd, so the cwd stands
 * in for the missing root; a supplied root is judged in its written and its
 * symlink-resolved form. A Grep also floors from the sessions directory's
 * parent or an ancestor of it when it can reach it (see
 * {@link _searchReachesSessions}) and no `glob` narrows it. A Glob returns
 * names only, so it floors only when rooted in the directories themselves.
 * Fails closed.
 * @param {string} toolName
 * @param {object} input
 * @param {string} [cwd]
 * @returns {boolean}
 */
function _searchRootFloored(toolName, input, cwd) {
  if (input === null || typeof input !== 'object') return false
  const base = (typeof cwd === 'string' && cwd.length > 0) ? cwd : process.cwd()
  const targets = _searchTargets(input)
  if (targets === null) return true
  const call = _newCall()
  try {
    const realBase = realpathDeepestAncestorSync(base)
    for (const target of targets) {
      const forms = [resolve(base, target), resolveTargetComponentwiseSync(realBase, target, call.walk)]
      for (const form of forms) {
        if (_hitsInboxSocketDir(form, call) || _isSessionsDir(form, call)) return true
        if (toolName === 'Grep' && !globAvoidsKeyFiles(input.glob) && _searchReachesSessions(form, call)) return true
        // Chroxy's per-session control files and config directory: a search
        // rooted in them, or one that can reach them (_searchCoversChroxyControl).
        if (_hitsChroxyControlState(form, true, call)) return true
        if (_searchCoversChroxyControl(form, toolName === 'Grep', call)) return true
        // A Grep rooted at a directory holding read-floored files reads them
        // unless a `glob` narrows it (the glob analysis floors one that can
        // select a protected file). A Glob returns names only, so it is not
        // judged here, as for the sessions directory's parent.
        if (toolName === 'Grep' && _isCredentialConfigDir(form, call) && !globNarrowsSearch(input.glob)) return true
      }
    }
    return false
  } catch {
    return true
  }
}

/**
 * Does the Grep `glob` field restrict which files are searched? Absent, empty,
 * and exclusion-only (`!x`) globs do not.
 * @param {unknown} glob
 * @returns {boolean}
 */
function globNarrowsSearch(glob) {
  if (glob === undefined || glob === null) return false
  if (typeof glob !== 'string') return true
  return glob.split(/[\s,]+/).some((piece) => piece.length > 0 && !piece.startsWith('!'))
}

/**
 * How a Grep's search location relates to a configured Claude config directory
 * whose name is not `.claude`: `near` when it is inside it or reaches it, and
 * `covers` when it is the root or above it (so a recursive search reaches the
 * files directly inside it). `near` makes its `glob` also be tested against
 * bare `settings*.json`. Fails closed: a location that cannot be resolved
 * counts as both.
 * @param {object} input
 * @param {string} [cwd]
 * @param {Function} [statFn]  injected `stat`, for tests
 * @returns {{ near: boolean, covers: boolean }}
 */
function _searchReachToConfigRoot(input, cwd, statFn) {
  const call = _newCall(statFn)
  const rule = _configRootRule(call)
  if (rule === null) return { near: false, covers: false }
  if (rule.failed) return { near: true, covers: true }
  const base = (typeof cwd === 'string' && cwd.length > 0) ? cwd : process.cwd()
  const targets = _searchTargets(input)
  if (targets === null) return { near: true, covers: true }
  const reach = { near: false, covers: false }
  try {
    const realBase = realpathDeepestAncestorSync(base)
    for (const target of targets) {
      const real = resolveTargetComponentwiseSync(realBase, target, { left: FLOOR_MAX_CALL_WALK })
      const { inside, covers } = _rootRelation(rule, real, true, call)
      if (inside !== null || covers) reach.near = true
      if (covers) reach.covers = true
    }
    return reach
  } catch {
    return { near: true, covers: true }
  }
}

/**
 * Internals exposed for tests only: they take an injected `stat` so the
 * fail-closed paths (a lookup that errors, a spent budget) can be driven
 * without making a real directory unreadable.
 */
export const floorInternalsForTest = {
  hooksDirFor,
  hooksVerdict(resolved, { hooksDir, secretsOnly = false } = {}) {
    const call = _newCall()
    call.hooksDir = hooksDir
    return _hitsChroxyControlState(resolved, secretsOnly, call)
  },
  unknownHooksDirReports() {
    return _unknownHooksDirReports
  },
  sameName(a, b) {
    return _sameName(a, b, _newCall())
  },
  hitsConfigRoot(resolved, secretsOnly, statFn, budget, configDirFn) {
    const call = _newCall(statFn)
    call.configDirFn = configDirFn
    if (budget !== undefined) call.idBudget.left = budget
    // An array is evaluated within ONE call, sharing its lookups and budget.
    let hit = false
    for (const target of Array.isArray(resolved) ? resolved : [resolved]) {
      if (_hitsConfigRoot(target, secretsOnly, call)) hit = true
    }
    return hit
  },
  hitsInboxSocketDir(resolved, inboxDirs) {
    const call = _newCall()
    call.inboxDirs = inboxDirs
    return _hitsInboxSocketDir(resolved, call)
  },
  protectedRootVerdicts(resolved, { configDirFn, inboxDirs, resolveRootFn } = {}) {
    const call = _newCall()
    call.configDirFn = configDirFn
    call.inboxDirs = inboxDirs
    call.resolveRootFn = resolveRootFn
    return {
      inbox: _hitsInboxSocketDir(resolved, call),
      sessionsDir: _isSessionsDir(resolved, call),
      reaches: _searchReachesSessions(resolved, call),
    }
  },
  // One resolved target through the segment scan, with the temp dir, its
  // expanded spelling and root resolution injected, so a Windows host's
  // short-name temp dir can be simulated anywhere.
  scanVerdict(base, resolved, { secretsOnly = false, tmpDir, nativeRealpath, resolveRootFn, hooksDir } = {}) {
    const call = _newCall()
    call.tmpDirFn = tmpDir === undefined ? undefined : () => tmpDir
    call.nativeRealpathFn = nativeRealpath
    call.resolveRootFn = resolveRootFn
    if (hooksDir !== undefined) call.hooksDir = hooksDir
    return _scanResolvedTarget(base, resolved, secretsOnly, false, call)
  },
  // The temp-dir prefix rewrite alone, with the path module injected, so the
  // Windows spelling rules can be tested from any host.
  expandTmpPrefix(p, { tmpDir, nativeRealpath, pathImpl }) {
    const call = _newCall()
    call.tmpDirFn = () => tmpDir
    call.nativeRealpathFn = nativeRealpath
    call.pathImpl = pathImpl
    return _withExpandedTmpDir(p, call)
  },
  globAvoidsKeyFiles(glob) {
    return globAvoidsKeyFiles(glob)
  },
  searchReach(input, cwd, statFn) {
    return _searchReachToConfigRoot(input, cwd, statFn)
  },
}
