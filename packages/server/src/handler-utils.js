/**
 * Shared utilities, constants, and validators for message handlers.
 *
 * This module is the dependency root for handler modules — it must NOT
 * import from ws-message-handlers.js or any handler module to avoid
 * circular dependencies.
 */
import fs, { statSync, realpathSync } from 'fs'
import { readContainedBytesSync } from './utils/regular-file.js'
import { configDirRuleSync } from './ws-file-ops/common.js'
import { homedir } from 'os'
import { join, dirname, resolve, relative, sep, basename, isAbsolute, parse, posix as posixPath, win32 as win32Path } from 'path'
import { createLogger } from './logger.js'
import { configDir } from './config-dir.js'
import { isPathWithin as isPathWithinCanonical } from './utils/path-containment.js'
import { resolveClaudeConfigDirOverride } from './utils/claude-config-dir.js'
import { canonicalName, segmentName } from './permission-floor.js'
import { getProviderPermissionModeSupport } from './permission-mode-support.js'
import { isBoundClient, isBoundToOtherSession } from './environments/authority.js'
import { publicBoundSessionId } from './principal-binding.js'

const log = createLogger('handler-utils')

// -- Permission modes --
// `description` is a short, plain-English sentence the dashboard
// surfaces as a tooltip / inline hint (#4013). Keep terse — the picker
// space is limited and screen readers re-narrate the whole string.
// Auto copy names the Chroxy prompt floor explicitly: the provider may run in
// its native bypass mode underneath, but protected paths and secret reads are
// still intercepted before execution.
//
// #6638: the mode IDs are provider-independent, but the descriptions are NOT —
// the default copy is Claude-oriented (Read/Write/Edit tool names, the
// `--dangerously-skip-permissions` flag, real plan mode). Codex has different
// tools (apply_patch / shell / connectors) and no plan enforcement, so
// `getPermissionModes('codex')` returns codex-tuned copy. Callers pass the active
// session's provider; a switch re-sends `available_permission_modes` (session-handlers).
const MODE_LABELS = { approve: 'Approve', acceptEdits: 'Accept Edits', auto: 'Auto', plan: 'Plan' }
const MODE_DESCRIPTIONS = {
  default: {
    approve: 'Default. Tool approval requests sent by the provider are shown in the dashboard or mobile app.',
    acceptEdits: 'Auto-approve Read/Write/Edit/NotebookEdit/Glob/Grep approval requests. Other approval requests still prompt.',
    auto: 'Auto-approve ordinary tool calls without prompting.',
    plan: 'Plan mode — the provider is asked to plan before acting; tool approval requests still prompt.',
  },
  codex: {
    approve: 'Default. Approval requests sent by codex are shown in Chroxy; sandbox-authorized actions may run without a request.',
    acceptEdits: 'Auto-approve codex file-edit approval requests (apply_patch). Other native approval requests still prompt; sandbox-authorized actions may run without a request.',
    // #8619: codex keeps approvalPolicy `on-request` in Auto (never `never`), so
    // every native approval request still reaches Chroxy's floor; the sandbox
    // gap is the same in every mode and is stated here rather than implied.
    auto: 'Auto-approve codex command, file-edit and connector approval requests that pass the protected-path / secret-read floor; floor hits and sandbox-scope escalation requests still prompt (codex keeps approvalPolicy `on-request`). Sandbox-authorized actions never raise a request in any mode.',
    plan: 'Not a distinct codex mode — behaves like Approve (codex has no plan enforcement).',
  },
}
const MODE_IDS = ['approve', 'acceptEdits', 'auto', 'plan']
const buildModes = (desc) => MODE_IDS.map((id) => ({ id, label: MODE_LABELS[id], description: desc[id] }))

// The default (Claude) mode list. Kept as a named export for back-compat.
export const PERMISSION_MODES = buildModes(MODE_DESCRIPTIONS.default).map((mode) => ({
  ...mode,
  ...getProviderPermissionModeSupport(undefined, mode.id),
}))

// #8090 — the advertised list follows `capabilities.planMode` directly, for
// EVERY provider that declares it `false` (claude-tui, codex app-server/-exec,
// byok, gemini, ...), not just claude-tui. (sdk-session declared `planMode:
// false` too at the time this was written; #8153 found the capability was
// stale — the SDK's own `'plan'` pass-through was never gated — and flipped
// it to `true`, so sdk-session no longer belongs in this list.) This is the
// same rule the dashboard has applied since #8087/#8084 — `showPlanMode:
// caps?.planMode !== false` in `packages/dashboard/src/App.tsx`, consumed by
// `CreateSessionModal.tsx` — so every client that trusts the server flag
// (mobile, dashboard, any future client) agrees with the dashboard instead of
// disagreeing per provider. An earlier version of this check special-cased
// `provider === 'claude-tui'`; that made mobile disagree with the dashboard
// for codex/byok/gemini, and is exactly the "hardcoded list beside a growing
// set" shape docs/false-safety-guards.md catalogues as a recurring defect
// class, so it was replaced with the plain capability check below.
//
// This is intentionally NOT folded into `getProviderPermissionModeSupport()`
// itself, which also feeds `assertProviderPermissionModeSupported`
// (session-manager.js's create/restore chokepoint, BaseSession's
// constructor) and `BaseSession.setPermissionMode()`. Those three
// deliberately keep accepting `plan` on every provider regardless of
// `planMode` — see claude-tui-session.test.js's "setPermissionMode no-ops
// cleanly when sidecar path is null" (asserts a direct
// `setPermissionMode('plan')` call still updates state on claude-tui) and
// this file's own "keeps Approve, Accept Edits, and Plan available" test
// (codex app-server stays constructible with `permissionMode: 'plan'`) — so a
// capability check in the shared function would throw there, and would also
// turn boot restore of any already-persisted `plan`-mode session, on ANY of
// these providers, into a failed "needs attention" restore over what is
// really just an advertising correction (nothing has ever gated `plan` at
// create/restore time). So a persisted or restored plan-mode session is
// never broken by this fix, on claude-tui or any other provider.
export function isPlanModeUnsupported(ProviderClass, modeId) {
  return modeId === 'plan' && ProviderClass?.capabilities?.planMode === false
}

/**
 * The permission-mode list with descriptions tuned to the given provider (#6638).
 * Codex gets codex-specific copy; everything else gets the default. The mode IDs
 * are identical across providers, so validation (ALLOWED_PERMISSION_MODE_IDS) is
 * provider-independent.
 * @param {string|null|undefined} provider
 */
export function getPermissionModes(provider, ProviderClass) {
  const modes = provider === 'codex' ? buildModes(MODE_DESCRIPTIONS.codex) : buildModes(MODE_DESCRIPTIONS.default)
  return modes.map((mode) => {
    const support = isPlanModeUnsupported(ProviderClass, mode.id)
      ? { supported: false, enforcement: 'unsupported' }
      : getProviderPermissionModeSupport(ProviderClass, mode.id)
    if (!support.supported) {
      return {
        ...mode,
        label: `${mode.label} (unavailable)`,
        description: mode.id === 'plan'
          ? 'Unavailable for this provider: it has no plan mode, so tool calls are not restricted to read-only.'
          : 'Unavailable for this provider: its adapter cannot intercept protected-path or secret-read actions before execution.',
        ...support,
      }
    }
    const enforcementNote = !ProviderClass
      ? ''
      : support.enforcement === 'chroxy'
        ? ' Protected paths and secret reads always require a Chroxy prompt.'
        : ' Protected-path and secret-read enforcement is not reported by this provider.'
    return { ...mode, description: `${mode.description}${enforcementNote}`, ...support }
  })
}

export const ALLOWED_PERMISSION_MODE_IDS = new Set(PERMISSION_MODES.map((m) => m.id))

/** Pairing-issued clients cannot start or reopen a session in Auto. */
export function allowsAutoAtAdmission(client, config) {
  if (isBoundClient(client)) return false
  return client.isPrimaryToken === true ||
    (config?.noAuth === true && client.loopbackAtUpgrade === true && client.pairingCredential == null)
}

// -- Attachment validation constants --
export const MAX_ATTACHMENT_COUNT = 5
export const MAX_IMAGE_SIZE = 2 * 1024 * 1024       // 2MB decoded
export const MAX_DOCUMENT_SIZE = 5 * 1024 * 1024    // 5MB decoded
export const ALLOWED_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp'])
export const ALLOWED_DOC_TYPES = new Set(['application/pdf', 'text/plain', 'text/markdown', 'text/csv', 'application/json'])

/**
 * Validate an attachments array from a WebSocket message.
 * Returns null if valid, or an error string if invalid.
 */
export function validateAttachments(attachments) {
  if (!Array.isArray(attachments)) return 'attachments must be an array'
  if (attachments.length > MAX_ATTACHMENT_COUNT) return `too many attachments (max ${MAX_ATTACHMENT_COUNT})`
  for (let i = 0; i < attachments.length; i++) {
    const att = attachments[i]
    if (!att || typeof att !== 'object') return `attachment[${i}]: not an object`
    if (typeof att.type !== 'string' || (att.type !== 'image' && att.type !== 'document' && att.type !== 'file_ref')) {
      return `attachment[${i}]: type must be 'image', 'document', or 'file_ref'`
    }

    // file_ref: project-relative path — server reads content before sending to Claude
    if (att.type === 'file_ref') {
      if (typeof att.path !== 'string' || !att.path.trim()) {
        return `attachment[${i}]: file_ref requires a non-empty path`
      }
      // #7273 — test BOTH path namespaces, not just the host's. `startsWith('/')`
      // missed every Windows absolute spelling (`C:\\x`, `\\\\server\\share\\x`,
      // `\\\\?\\C:\\x`), and `split('/')` missed `..\\..\\etc\\passwd` because on
      // Windows the separator is a backslash. Checking win32 AND posix means the
      // answer does not depend on which OS the daemon happens to run, and a
      // POSIX daemon rejecting `C:\\x` costs nothing — it is not a path it could
      // usefully serve anyway.
      if (posixPath.isAbsolute(att.path) || win32Path.isAbsolute(att.path)) {
        return `attachment[${i}]: file_ref path must not be absolute`
      }
      if (att.path.split(/[\\/]/).includes('..')) {
        return `attachment[${i}]: file_ref path must not contain traversal (..)`
      }
      continue
    }

    if (typeof att.mediaType !== 'string') return `attachment[${i}]: missing mediaType`
    if (typeof att.data !== 'string') return `attachment[${i}]: missing data`
    if (typeof att.name !== 'string') return `attachment[${i}]: missing name`

    if (att.type === 'image' && !ALLOWED_IMAGE_TYPES.has(att.mediaType)) {
      return `attachment[${i}]: type 'image' requires an image mediaType`
    }
    if (att.type === 'document' && !ALLOWED_DOC_TYPES.has(att.mediaType)) {
      return `attachment[${i}]: type 'document' requires a document mediaType`
    }

    const decodedSize = Math.ceil(att.data.length * 3 / 4)
    const maxSize = att.type === 'image' ? MAX_IMAGE_SIZE : MAX_DOCUMENT_SIZE
    if (decodedSize > maxSize) {
      return `attachment[${i}]: exceeds ${maxSize / (1024 * 1024)}MB limit`
    }
  }
  return null
}

const MAX_FILE_REF_SIZE = 1 * 1024 * 1024 // 1MB max per file_ref
const FILE_REF_CONFIG_DIR_REFUSAL = 'the chroxy config directory is managed by the daemon'

/**
 * Resolve file_ref attachments by reading file content from the session's cwd.
 * Converts file_ref entries to standard document attachments with base64 data.
 * Non-file_ref attachments are passed through unchanged.
 *
 * The config directory itself and any file directly in it (plus the archive
 * subtree) are daemon-managed state and are refused here with the same rule the
 * file viewer applies (`isConfigDirOrDirectChild`, in its synchronous form so
 * this stays synchronous and the input handler never yields here): once on the
 * requested path, before anything about the target is looked up, so a missing
 * and an existing name answer the same; and again on the resolved path just
 * before the read, so a link re-pointed in between is judged by where it lands.
 *
 * @param {Array} attachments - Validated attachment array
 * @param {string} cwd - Session working directory
 * @returns {Array} Resolved attachments (file_ref → document with inline text)
 */
export function resolveFileRefAttachments(attachments, cwd) {
  if (!attachments?.length || !cwd) return attachments
  return attachments.map(att => {
    if (att.type !== 'file_ref') return att
    const absPath = resolve(cwd, att.path)
    // Security: ensure resolved path is within cwd.
    //
    // #7273 — this was `rel.startsWith('..') || resolve(cwd, rel) !== absPath`,
    // which FAILS OPEN on Windows. `path.win32.relative()` only emits a
    // `..`-prefixed path when both sides share a root; across roots it returns
    // the target verbatim, so `D:\\secrets\\x`, `\\\\host\\share\\x` and
    // `\\\\?\\C:\\Users\\dev\\.ssh\\id_rsa` all passed. The round-trip half was a
    // tautology for exactly those inputs (`resolve(cwd, absTarget) === absTarget`),
    // so it caught nothing either. `isPathWithin` is root-aware.
    const cwdAbs = resolve(cwd)
    if (!isPathWithin(absPath, cwdAbs)) {
      return { type: 'document', mediaType: 'text/plain', data: Buffer.from(`[Error: cannot read file outside project: ${att.path}]`).toString('base64'), name: att.name || att.path }
    }
    const errBody = (text) => ({ type: 'document', mediaType: 'text/plain', data: Buffer.from(`[Error: ${text}: ${att.path}]`).toString('base64'), name: att.name || att.path })
    // Daemon-managed state (the config directory and the files directly in it)
    // is refused before the target is looked up, so the reply does not depend on
    // whether the name exists. A path that cannot be resolved is refused below,
    // where realpath meets the same failure.
    if (configDirRuleSync(absPath) === 'protected') return errBody(FILE_REF_CONFIG_DIR_REFUSAL)
    // Security: verify after symlink resolution to prevent symlink escape, then
    // read the RESOLVED path through one descriptor whose identity is checked
    // against it (utils/regular-file.js readContainedBytesSync), so a link planted
    // after the check cannot redirect the read.
    let realAbs
    let realCwd
    try {
      realAbs = realpathSync(absPath)
      realCwd = realpathSync(cwd)
      // Same root-awareness fix as layer 2 — this re-check repeated the flaw
      // verbatim, so it could not catch what layer 2 let through.
      if (!isPathWithin(realAbs, realCwd)) return errBody('cannot read file outside project')
    } catch (err) {
      // A target that does not exist is reported as such and is NOT read later:
      // reading it anyway would admit a link planted in between. Anything else
      // — EACCES, ELOOP, or an EINVAL out of isPathWithin — means the
      // containment question was NOT answered ("could not check" must never read
      // as "nothing to check", #7273 review).
      if (err?.code === 'ENOENT') return errBody('file not found')
      return errBody('cannot read file outside project')
    }
    // The same rule on the resolved path, which is the one that is read: a link
    // re-pointed after the first check is judged by where it now lands. Only a
    // path known to be outside the protected set is read (fails closed).
    const rule = configDirRuleSync(realAbs)
    if (rule === 'protected') return errBody(FILE_REF_CONFIG_DIR_REFUSAL)
    if (rule !== 'open') return errBody('cannot read file outside project')
    try {
      const report = {}
      const raw = readContainedBytesSync(realAbs, realCwd, MAX_FILE_REF_SIZE, { report })
      if (raw === null) {
        if (report.reason === 'too-large') return errBody(`file too large (${(report.size / 1024).toFixed(0)}KB, max 1MB)`)
        if (report.reason === 'not-regular') return errBody('not a regular file')
        if (report.reason === 'missing') return errBody('file not found')
        if (report.reason === 'denied') return errBody('permission denied')
        return errBody('cannot read file outside project')
      }
      const sample = raw.subarray(0, 8192)
      if (sample.includes(0)) {
        return { type: 'document', mediaType: 'text/plain', data: Buffer.from(`[Error: binary file not supported: ${att.path}]`).toString('base64'), name: att.name || att.path }
      }
      const content = raw.toString('utf-8')
      return { type: 'document', mediaType: 'text/plain', data: Buffer.from(content).toString('base64'), name: att.name || att.path }
    } catch (err) {
      const msg = err?.code === 'ENOENT' ? 'file not found' : err?.code === 'EACCES' ? 'permission denied' : 'read error'
      return { type: 'document', mediaType: 'text/plain', data: Buffer.from(`[Error: ${msg}: ${att.path}]`).toString('base64'), name: att.name || att.path }
    }
  })
}

/**
 * Directories within $HOME that hold credentials or other sensitive
 * material a session should NEVER use as a working directory. Found in
 * the 2026-04-11 production readiness audit (Adversary A1 + Blocker 1):
 * the old validateCwdWithinHome accepted any $HOME-relative path,
 * letting an authenticated client set cwd to ~/.ssh / ~/.aws / etc. and
 * read or write credentials via the normal file-op handlers.
 *
 * Match semantics: the FIRST path segment of the real-resolved cwd
 * relative to $HOME must not match any entry. So `~/.ssh/keys` is
 * rejected (first segment `.ssh`) but `~/projects/foo/.ssh/keys` is
 * allowed (first segment `projects`). Project-local directories that
 * happen to contain a `.ssh` subdir are NOT blocked — blocking them
 * would be overly restrictive for legitimate tooling that scaffolds
 * these directories inside project trees.
 *
 * The check is layered on top of the existing home-prefix check, so
 * it's defense-in-depth — active whether or not the user has also set
 * an explicit workspaceRoots allowlist.
 */
const FORBIDDEN_HOME_SUBDIRS = new Set([
  '.ssh',
  '.aws',
  '.azure',         // `az login` tokens + service-principal secrets
  '.gcloud',        // legacy path (GCP's newer tools use ~/.config/gcloud)
  '.gnupg',
  '.docker',
  '.kube',
  '.config',        // blocks ~/.config/gcloud, ~/.config/gh, ~/.config/op, etc.
  '.netrc',         // file, but catch accidental dir usage
  '.password-store',
  '.pgpass',
  '.git-credentials',
  '.npmrc',
  '.yarnrc',
  '.pypirc',
  '.m2',            // Maven settings.xml frequently holds repo credentials
  '.terraform.d',   // Terraform Cloud login tokens
  '.helm',          // Helm repo credentials
  '.rclone',        // rclone remote configs with cloud-storage keys
  '.dbt',           // dbt profiles with warehouse passwords
  '.passage',       // passage password store
  // Chroxy's own internal state: supervisor PID, known-good git ref,
  // push tokens, config. Added 2026-04-11 (Adversary A9) — without
  // this, an authenticated client could create a session in
  // ~/.chroxy, write_file `known-good-ref`, and poison the
  // supervisor's crash-rollback target.
  '.chroxy',
  // Claude Code's own internal state: conversation JSONLs, settings,
  // hooks. Pairs with the A8 conversation-scope fix — prevents a
  // bound client from creating a session that writes directly into
  // the JSONL ring Claude Code is reading from.
  '.claude',
])

// #5835: a client "views" a session iff it's its active session or in its
// subscribed set — the SAME viewing clause ws-forwarding's terminalSubscriberFilter
// uses to scope terminal_output/terminal_size broadcasts. Every PTY-touching
// terminal handler (terminal_size send, terminal_resize, terminal_input) gates on
// this so a client that merely knows a session id — but isn't watching it — can't
// drive or leak its terminal (#5840 review; extended to terminal_input in #5842).
// Shared here so the session-handlers and input-handlers copies can't drift.
//
// #6030: this is ALSO the single source of truth for the answer-authorization
// invariant "who may ANSWER a permission/question == who could have RECEIVED it".
// The broadcaster's recipient predicate (_matchesSession), the unbound
// AskUserQuestion answer guard (input-handlers.js, #4788), and the unbound
// permission-response guard (settings-handlers.js, #4798) all route through this
// SAME function — so if the receiver set is ever widened (a new viewer class, the
// LAN shared-session epic), the answer guards follow automatically and cannot
// drift back into the cross-session answer-hijack vector #4788/#4798 closed.
export function isSessionViewer(client, sid) {
  return client.activeSessionId === sid ||
    Boolean(client.subscribedSessionIds && client.subscribedSessionIds.has(sid))
}

// #5985b (epic #5982): is this session entry a general-purpose user shell? The
// session-scoped viewer/primary-claim gates that suffice for the claude-tui
// mirror are NOT enough for a root shell — terminal_subscribe (output exfil),
// terminal_resize, and terminal_input must additionally require the PRIMARY
// token class (swarm-audit findings C1/C4). Reads the positive `isUserShell`
// class discriminator (false on every existing session type), so the gates that
// call this are inert until the UserShellSession provider lands (#5983).
export function isUserShellSession(entry) {
  return entry?.session?.constructor?.isUserShell === true
}

// #5835 / audit P1-2: the single predicate for who RECEIVES a session's live
// terminal mirror — opted into the terminal (`terminalSessionIds`) AND a viewer
// of the session (`isSessionViewer`). The delivery filter
// (ws-forwarding's terminalSubscriberFilter) and the coalescer gate
// (ws-server's _syncTerminalMirror) MUST use the SAME predicate: gate-true /
// filter-false wastes the coalescer on nobody, and gate-false / filter-true is
// a black terminal for a real viewer. Both inlined it before and could drift;
// shared here so they can't.
export function terminalMirrorRecipient(client, sid) {
  return Boolean(client.terminalSessionIds && client.terminalSessionIds.has(sid)) &&
    isSessionViewer(client, sid)
}

// The single rule for whether `client` may see a web task (list, teleport and the
// task_created / task_updated / task_error pushes all route through it): an
// unbound client sees every task; a session-scoped client sees none. A task
// records the directory it was started in but not the session that started it, so
// there is no way to tell a scoped client's own task from a sibling's in the same
// directory — and a directory match is not ownership. The parameters after
// `client` are kept so the call sites read as before.
export function canClientSeeWebTask(client, _task, _sessionManager) {
  return !isBoundClient(client)
}

// #7273 — this WAS a hand-rolled prefix match. It handled the trailing-separator
// case (which most of the other copies did not) but stayed case-SENSITIVE and,
// more seriously, shared the `relative()`-family's blindness to a target on a
// DIFFERENT Windows root. The predicate now has exactly one implementation, in
// `utils/path-containment.js`; this is a named re-export so the existing
// importers (conversation-scope.js and four call sites below) keep working.
//
// NOTE the contract change: the canonical helper THROWS EINVAL on a
// non-absolute argument rather than quietly answering a question about the
// server process's cwd. Every call site in this file passes realpath'd absolute
// paths. The one caller that can be handed an arbitrary string —
// conversation-scope.js, reading a cwd out of a JSONL record — guards for it
// explicitly and fails closed.
export const isPathWithin = isPathWithinCanonical

/**
 * Resolve `p` to the spelling the filesystem itself reports.
 *
 * Every side of the working-directory policy (the cwd, `$HOME`, each
 * workspace root, the daemon config root) goes through THIS function, so they
 * are compared in the same spelling. The JS `realpathSync` follows symlinks but
 * keeps the caller's letter case, and `isPathWithin` compares case-sensitively
 * on POSIX; on a case-insensitive volume (the macOS default) a path spelled
 * `/Users/CHRIS/.ssh` names the same directory as `/Users/chris/.ssh` yet
 * shares no prefix with it. `realpathSync.native` reports the on-disk letter
 * case (the same answer `fs/promises` `realpath` gives the file-ops layer), so
 * all sides agree on one spelling whichever way the caller typed it.
 *
 * The native function is looked up at CALL time on purpose: tests replace
 * `fs.realpathSync.native`, and a module-level alias would keep pointing at the
 * original.
 */
function canonicalRealpath(p) {
  return realpathSync.native(p)
}

const CREDENTIAL_DIR_DENIED = 'Directory is not allowed: credential/config directories under $HOME are blocked for security'
const CONFIG_DIR_DENIED = 'Directory is not allowed: the chroxy config/state directory is blocked for security'
const CLAUDE_CONFIG_DIR_DENIED = 'Directory is not allowed: the configured Claude config directory is blocked'

/**
 * Returns true if `absPath` touches any FORBIDDEN_HOME_SUBDIRS entry
 * at any depth below $HOME. E.g. `/home/user/.ssh` and
 * `/home/user/.config/gcloud/credentials` both match.
 *
 * The match is CASE-INSENSITIVE on purpose: on case-insensitive
 * filesystems (macOS APFS default, Windows NTFS default), `~/.SSH` is
 * the same directory as `~/.ssh` but the raw Set lookup would miss it
 * — trivially bypassing the deny-list with `cwd: ~/.SSH`. Doing a
 * lowercase compare closes that bypass on every filesystem. On
 * case-sensitive filesystems nobody sensibly creates two distinct
 * `.ssh`/`.SSH` directories, so the broader match is safe.
 * Found by agent review on PR #2808.
 *
 * This is a test of the path's SPELLING only. One directory can also be reached
 * through a symlinked entry or a second mount path; `protectedDirectoryDenial`
 * recognises those by the filesystem object itself and runs alongside this.
 */
function pathTouchesForbiddenSubdir(absPath, home) {
  if (!isPathWithin(absPath, home)) return false
  const rel = relative(home, absPath)
  if (rel === '') return false
  const firstSegment = rel.split(sep)[0].toLowerCase()
  return FORBIDDEN_HOME_SUBDIRS.has(firstSegment)
}

/** ENOENT / ENOTDIR: nothing is there (absent, or a dangling link). */
function isAbsentError(err) {
  return err?.code === 'ENOENT' || err?.code === 'ENOTDIR'
}

/** `p` followed by each of its ancestors, ending at the filesystem root. */
function withAncestors(p) {
  const chain = [p]
  let parent = dirname(p)
  while (parent !== chain[chain.length - 1]) {
    chain.push(parent)
    parent = dirname(parent)
  }
  return chain
}

/**
 * Which filesystem object is at `p` (following symlinks): a `device:inode` id,
 * or `id: null` when the filesystem reports inode 0, which every object shares
 * and so identifies nothing. Throws whatever `stat` throws.
 *
 * Looked up through the `fs` object at CALL time (not the named `statSync`
 * import), so tests can replace `fs.statSync`.
 */
function filesystemIdentity(p) {
  const st = fs.statSync(p, { bigint: true })
  return { id: st.ino === 0n ? null : `${st.dev}:${st.ino}`, isDirectory: st.isDirectory() }
}

/**
 * Decides, by filesystem object rather than by spelling, whether `realCwd` is
 * inside a protected directory. Returns the message to refuse with, or null.
 *
 * Spelling is not enough: a symlinked `~/.ssh`, an APFS firmlink
 * (`/System/Volumes/Data/Users/me/.ssh`), a Linux bind mount or a Windows volume
 * mount point all give one directory several paths, and `realpath` keeps each
 * spelling. So the protected directories are identified by `device:inode` and
 * `realCwd` and each of its ancestors is checked against them. A second path is
 * therefore recognised when it passes THROUGH the protected directory itself; a
 * second path to a SUBDIRECTORY of one (a bind mount of `~/.config/gcloud`
 * elsewhere, say) never passes through it and is not covered.
 *
 * Protected: each directory `$HOME/<FORBIDDEN_HOME_SUBDIRS entry>` that exists,
 * and the daemon config root. `stat` follows symlinks, so a symlinked entry
 * counts as the directory it leads to. The entries come from two sources, merged:
 * every literal protected name, looked up individually (the filesystem's own name
 * resolution applies: on APFS `~/.ssh` also resolves an entry stored as
 * `.\u017Fsh`), and the `$HOME` listing matched case-insensitively (which finds a
 * case variant such as `~/.SSH` on a case-sensitive volume). An unreadable
 * listing therefore costs only the second source; the literal names still apply.
 * Per candidate:
 *   - ENOENT / ENOTDIR: nothing is there (absent, or a dangling link). Skipped,
 *     so a stale entry cannot lock anyone out.
 *   - any other error: it exists but cannot be checked, so EVERY session start
 *     refuses, whatever its cwd, with a message naming it (`~/`-relative, never
 *     an absolute path), until it is fixed or removed.
 *   - not a directory (`.netrc`, `.npmrc`, ...): a directory cwd cannot be
 *     inside it, so it is skipped.
 *   - inode 0: no identity, so it is never matched by id; it falls back to path
 *     containment against its canonical realpath instead. If that path is absent
 *     (ENOENT / ENOTDIR) the candidate is skipped; any other error refuses.
 *   - a credential ENTRY that is `$HOME` or an ancestor of it: dropped (not
 *     credential-only; the name test still covers the entry by its own
 *     `$HOME`-relative spelling). This applies to credential entries only: the
 *     config root is never exempted, so if it holds `$HOME` everything under it
 *     is refused, as the spelling check already does.
 * A stat error on `$HOME` or one of its ancestors, or on an ancestor of
 * `realCwd`, also refuses every session start the same way. One loop serves both
 * kinds of protected directory.
 */
function protectedDirectoryDenial(realCwd, home, { claudeConfigOnly = false } = {}) {
  const cannotCheck = (what, err) => `Directory is not allowed: cannot check ${what} (${err?.code ?? 'unknown error'}); fix or remove it`

  // Names to look up: every literal protected name, plus the case variants the
  // listing of $HOME shows. If the listing fails for any reason only the second
  // source is lost; the literal names are stat'd individually below and keep
  // their own skip/refuse rules. (`fs.readdirSync` is called through `fs`, like
  // `fs.statSync`, so tests can replace it.)
  let listed = []
  try {
    listed = fs.readdirSync(home)
  } catch {
    listed = []
  }
  const names = new Set(FORBIDDEN_HOME_SUBDIRS)
  for (const name of listed) {
    if (FORBIDDEN_HOME_SUBDIRS.has(name.toLowerCase())) names.add(name)
  }
  const candidates = []
  for (const name of claudeConfigOnly ? [] : names) {
    candidates.push({
      path: join(home, name),
      what: `the protected home entry ~/${name}`,
      denial: CREDENTIAL_DIR_DENIED,
      exemptWhenHoldingHome: true,
    })
  }
  if (!claudeConfigOnly) candidates.push({ path: configDir(), what: 'the chroxy config/state directory', denial: CONFIG_DIR_DENIED, exemptWhenHoldingHome: false })
  // The configured Claude config directory, like `~/.claude`. Recognised by
  // filesystem object, so a symlinked or second-path spelling is refused too.
  // Dropped when it holds $HOME (the lockout guard below), so an override of
  // `$HOME` or an ancestor does not refuse every directory.
  const claudeOverride = claudeConfigDirOverride()
  if (claudeOverride !== null) {
    candidates.push({ path: claudeOverride, what: 'the configured Claude config directory', denial: CLAUDE_CONFIG_DIR_DENIED, exemptWhenHoldingHome: true })
  }

  const byIdentity = new Map() // id -> candidates, credential entries before the config root
  const byPath = []
  for (const candidate of candidates) {
    let found
    try {
      found = filesystemIdentity(candidate.path)
    } catch (err) {
      if (isAbsentError(err)) continue
      return cannotCheck(candidate.what, err)
    }
    if (!found.isDirectory) continue
    if (found.id === null) byPath.push(candidate)
    else {
      // One object reached under several names is one holder per kind.
      const holders = byIdentity.get(found.id) ?? []
      if (!holders.some((holder) => holder.denial === candidate.denial)) byIdentity.set(found.id, [...holders, candidate])
    }
  }
  if (byIdentity.size === 0 && byPath.length === 0) return null

  // Lockout guard: a credential entry that holds $HOME itself (a symlinked entry
  // pointing at `~` or above) would otherwise refuse every directory. The config
  // root is never exempted.
  const homeLineage = new Set()
  for (const dir of withAncestors(home)) {
    let found
    try {
      found = filesystemIdentity(dir)
    } catch (err) {
      if (isAbsentError(err)) continue
      return cannotCheck('the home directory', err)
    }
    if (found.id !== null) homeLineage.add(found.id)
  }
  for (const [id, holders] of byIdentity) {
    const kept = holders.filter((candidate) => !(candidate.exemptWhenHoldingHome && homeLineage.has(id)))
    if (kept.length === 0) byIdentity.delete(id)
    else byIdentity.set(id, kept)
  }

  for (const candidate of byPath) {
    let real
    try {
      real = canonicalRealpath(candidate.path)
    } catch (err) {
      if (isAbsentError(err)) continue
      return cannotCheck(candidate.what, err)
    }
    // For the config root this condition changes nothing: an inode-0 config root
    // is compared by canonical path exactly as `pathTouchesConfigDir` already did.
    if (candidate.exemptWhenHoldingHome && isPathWithin(home, real)) continue
    if (isPathWithin(realCwd, real)) return candidate.denial
  }

  if (byIdentity.size > 0) {
    for (const dir of withAncestors(realCwd)) {
      let found
      try {
        found = filesystemIdentity(dir)
      } catch (err) {
        return cannotCheck('the parent directories of the working directory', err)
      }
      const hit = found.id === null ? undefined : byIdentity.get(found.id)?.[0]
      if (hit) return hit.denial
    }
  }
  return null
}

/**
 * Returns true if `absPath` is the daemon's own config/state root, or inside it.
 *
 * `FORBIDDEN_HOME_SUBDIRS` alone cannot express this (#7052). That set is a
 * list of literal FIRST SEGMENTS relative to `$HOME`, so it protects
 * `~/.chroxy` and nothing else — but since #7052 the state root follows
 * `CHROXY_CONFIG_DIR` and may be named anything (`$HOME/.local/state/chroxy`,
 * the XDG-correct location and a leading reason to set the var at all) or live
 * outside `$HOME` entirely, where a `$HOME`-relative check cannot reach.
 *
 * Left unguarded, an authenticated client could open a session with its cwd set
 * to the relocated root and then read `credentials.json`, `config.json` (which
 * carries the raw primary apiToken on hosts without a keychain — see
 * docs/security/bearer-token-authority.md), or `server-identity.json`; or write
 * `known-good-ref` to poison the supervisor's crash-rollback target, which is
 * the exact A9 attack the `.chroxy` entry was added for on 2026-04-11. Writing
 * the trust ledgers would pre-seed trust and turn the binary-provenance and
 * skill-trust gates into no-ops.
 *
 * Resolved per call, and derived from `configDir()` rather than a second copy
 * of the path — the whole point of #7052 is that there is one resolver.
 *
 * This is a test of the resolved SPELLING; a second path to the same directory
 * is recognised by the filesystem object in `protectedDirectoryDenial`.
 */
function pathTouchesConfigDir(absPath) {
  let realConfigDir
  try {
    // Canonical spelling, like `absPath`: a config root typed in another
    // letter case names the same directory on a case-insensitive volume.
    realConfigDir = canonicalRealpath(configDir())
  } catch {
    // The root does not exist yet. `absPath` already resolved to an existing
    // path, so it cannot be inside a directory that is not there.
    return false
  }
  return isPathWithin(absPath, realConfigDir)
}

/**
 * The configured Claude config directory (CLAUDE_CONFIG_DIR), as the shared
 * resolver accepts it, or null when none is set / it is not accepted (then
 * claude uses `~/.claude`, which FORBIDDEN_HOME_SUBDIRS covers).
 */
function claudeConfigDirOverride() {
  return resolveClaudeConfigDirOverride(process.env.CLAUDE_CONFIG_DIR)
}

// A path with every component folded the way the permission floor compares names
// (case, Unicode normalisation, trailing dots and spaces), so a spelling the
// filesystem treats as the same name compares equal.
function foldPath(p) {
  const { root } = parse(p)
  const parts = p.slice(root.length).split(/[\\/]+/).filter((x) => x.length > 0)
  return root.toLowerCase() + parts.map((x) => canonicalName(segmentName(x))).join(sep)
}

/**
 * The refusal for a session working directory inside the configured Claude
 * config directory (CLAUDE_CONFIG_DIR), or null. This is the check the session
 * manager applies at its single creation boundary, so every way a session gets
 * a cwd (an omitted cwd, the startup default, a restored session, a checkpoint
 * branch) is covered, not only the callers of {@link validateCwdAllowed}. A
 * directory that does not exist yet or cannot be resolved is left to the
 * existing directory checks.
 * @param {string} cwd
 * @returns {string|null}
 */
export function claudeConfigDirCwdDenial(cwd) {
  const override = claudeConfigDirOverride()
  if (override === null) return null
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) return null
  let home
  try {
    home = canonicalRealpath(homedir())
  } catch {
    home = homedir()
  }
  // A directory that is not created yet (a worktree about to be made, one about to
  // be recreated) is judged by its deepest existing ancestor plus the missing tail.
  let existing = resolve(cwd)
  const tail = []
  for (;;) {
    try {
      existing = canonicalRealpath(existing)
      break
    } catch (err) {
      if (!isAbsentError(err)) return CLAUDE_CONFIG_DIR_DENIED
      const parent = dirname(existing)
      if (parent === existing) return null
      tail.push(basename(existing))
      existing = parent
    }
  }
  if (isPathWithin(home, override)) return null
  const wouldBe = tail.length ? join(existing, ...tail.reverse()) : existing
  if (isPathWithin(foldPath(wouldBe), foldPath(override))) return CLAUDE_CONFIG_DIR_DENIED
  return protectedDirectoryDenial(existing, home, { claudeConfigOnly: true })
}

/**
 * Validate that a cwd path is allowed as a session working directory.
 *
 * Layers (each must pass):
 *
 * 1. Path hygiene — must exist, be a directory, and be realpath-
 *    resolvable. Catches broken or non-directory paths up front. Every
 *    path in this function is resolved to the filesystem's own letter case
 *    (canonicalRealpath), so differently spelled names of one directory compare
 *    equal on a case-insensitive volume.
 *
 * 2. Credential-directory deny-list — regardless of any allowlist, the
 *    cwd must NOT be inside any FORBIDDEN_HOME_SUBDIRS entry below
 *    $HOME. Closes the 2026-04-11 audit Adversary A1 attack where an
 *    authenticated client could set cwd to ~/.ssh to read credentials.
 *    The entries (and the config root) are also recognised by filesystem
 *    object, so a symlink or a second mount path of one is denied too. An entry
 *    or config root that exists but cannot be checked (or a parent directory of
 *    the cwd or of $HOME that cannot be stat'd) refuses EVERY session start,
 *    whatever its cwd, with a `cannot check ...; fix or remove it` message
 *    naming it (protectedDirectoryDenial).
 *
 * 3. Workspace allowlist (opt-in) — if `config.workspaceRoots` is a
 *    non-empty array, the cwd must be inside at least one of the
 *    realpath-resolved entries. This is the strict mode audit blocker 1
 *    recommends for security-conscious deployments.
 *
 * 4. Home fallback (default) — if no allowlist is configured, the cwd
 *    must still be inside $HOME. Preserves backward compatibility for
 *    existing deployments while the deny-list (layer 2) closes the
 *    worst of the attack surface.
 *
 * @param {string} cwd - Directory path to validate
 * @param {object} [config] - Optional runtime config. `config.workspaceRoots` is an array of absolute paths that form the allowlist. `config.homeOverride` is a test-only override for `os.homedir()`; setting it lets tests run hermetically against a throwaway directory without touching the real user home. Never use homeOverride in production code.
 * @returns {string|null} Error message (including the `cannot check ...` refusals) or null if valid
 */
export function validateCwdAllowed(cwd, config = null) {
  // Layer 1: path hygiene
  try {
    const s = statSync(cwd)
    if (!s.isDirectory()) return `Not a directory: ${cwd}`
  } catch {
    return `Directory does not exist: ${cwd}`
  }
  let realCwd
  try {
    realCwd = canonicalRealpath(cwd)
  } catch {
    return `Cannot resolve path: ${cwd}`
  }

  // Layer 2: credential-directory deny-list (always active).
  // `homeOverride` exists so tests can use a hermetic fake home
  // directory instead of creating throwaway dirs under the user's
  // real ~/.config. Never used in production — config.js does not
  // declare or forward homeOverride from user config.
  // #7273 review — BOTH sides must be realpath-resolved or the comparison is
  // meaningless. `realCwd` above is resolved; `homedir()` is not. When $HOME is
  // itself a symlink (common on macOS//home layouts and in containers), the
  // resolved cwd and the unresolved home share no prefix, `pathTouchesForbiddenSubdir`
  // returns false for every path, and the whole credential deny-list — ~/.ssh,
  // ~/.aws, ~/.config/gcloud — silently stops denying. Reproduced with a
  // positive control. Falls back to the raw value if it cannot be resolved,
  // which is the conservative direction: an unresolvable $HOME still gets a
  // prefix test rather than none.
  // Both sides are also resolved to the filesystem's own letter case
  // (canonicalRealpath), so a cwd or a $HOME typed in another case than the one
  // on disk still shares a prefix with the other side on a case-insensitive
  // volume.
  const rawHome = (config?.homeOverride && typeof config.homeOverride === 'string')
    ? config.homeOverride
    : homedir()
  let home
  try {
    home = canonicalRealpath(rawHome)
  } catch {
    home = rawHome
  }
  if (pathTouchesForbiddenSubdir(realCwd, home)) {
    return CREDENTIAL_DIR_DENIED
  }
  // Layer 2b: the daemon's OWN state root, wherever CHROXY_CONFIG_DIR put it.
  // Separate from the set above because that one matches literal first segments
  // under $HOME and cannot follow a relocated root (#7052).
  if (pathTouchesConfigDir(realCwd)) {
    return CONFIG_DIR_DENIED
  }
  // Layer 2c: the same protected directories recognised by filesystem object, so
  // a symlinked entry or a second mount path of one is refused too, and one that
  // cannot be checked refuses with a message instead of passing.
  const protectedDenial = protectedDirectoryDenial(realCwd, home)
  if (protectedDenial) return protectedDenial

  // Layer 3: explicit allowlist (opt-in, strict)
  const roots = Array.isArray(config?.workspaceRoots)
    ? config.workspaceRoots.filter((r) => typeof r === 'string' && r.length > 0)
    : []
  if (roots.length > 0) {
    let anyRootResolved = false
    for (const root of roots) {
      let realRoot
      try {
        // Canonical spelling, so a root typed in another letter case still
        // matches a cwd resolved from the same directory.
        realRoot = canonicalRealpath(root)
      } catch {
        // Configured root that doesn't resolve is a config error — skip
        // it rather than failing the whole check, but it can't match.
        continue
      }
      anyRootResolved = true
      if (isPathWithin(realCwd, realRoot)) return null
    }
    // If at least ONE root resolved, enforce strictly. Otherwise every
    // configured root is stale (mount offline, typo, removed dir) and
    // the user would be silently locked out of every session. Fall
    // through to the home-fallback in that case rather than denying
    // everything. Found by Copilot review on PR #2808.
    if (anyRootResolved) {
      return `Directory is not within any configured workspace root (${roots.length} configured)`
    }
    // else fall through to layer 4 home fallback
  }

  // Layer 4: home fallback (default)
  if (!isPathWithin(realCwd, home)) {
    return 'Directory must be within your home directory'
  }
  return null
}

/**
 * Startup advisory for the daemon's default cwd (#8303). A session created with
 * a blank cwd inherits it without going through {@link validateCwdAllowed}, so a
 * configured directory that an explicit New Session would refuse (outside
 * `workspaceRoots`/$HOME, or a credential directory) is otherwise accepted
 * silently. Advisory only: a blank cwd is still allowed to use it.
 * @param {string} defaultCwd
 * @param {object} [config]
 * @returns {string|null} a warning line, or null when the directory passes
 */
export function defaultCwdAdvisory(defaultCwd, config = null) {
  const denial = validateCwdAllowed(defaultCwd, config)
  if (!denial) return null
  return `Default working directory ${defaultCwd} fails the same check New Session applies (${denial}); ` +
    'a session created with a blank directory will still use it, but picking it explicitly will be refused'
}

/**
 * @deprecated Use validateCwdAllowed(cwd, config) instead.
 *
 * Kept as a back-compat alias that calls validateCwdAllowed with no
 * config, so the deny-list layer is still active for callers that
 * haven't been migrated yet. New code and tests should use the name
 * that reflects the current behavior.
 */
export function validateCwdWithinHome(cwd) {
  return validateCwdAllowed(cwd, null)
}

// Exported for tests
export { FORBIDDEN_HOME_SUBDIRS }

/** Broadcast client_focus_changed to other clients when a client's active session changes */
export function broadcastFocusChanged(client, sessionId, ctx) {
  ctx.transport.broadcast(
    { type: 'client_focus_changed', clientId: client.id, sessionId, timestamp: Date.now() },
    (c) => c.id !== client.id
  )
}

/**
 * Auto-subscribe all other authenticated clients to a session.
 * Call after creating a session so streaming messages reach every connected client
 * (dashboard, other mobile clients, etc.) without requiring explicit subscribe_sessions.
 */
export function autoSubscribeOtherClients(sessionId, excludeWs, ctx) {
  for (const [clientWs, c] of ctx.transport.clients) {
    if (c.authenticated && clientWs !== excludeWs) {
      // A client bound to another session is never subscribed to a new one. This also skips an
      // agent principal (sentinel binding): deliberate and fail-closed in S2, pinned by
      // tests/principal-dispatch-wiring.test.js; S3 changes it on purpose.
      if (isBoundToOtherSession(c, sessionId)) continue
      // #5563: route through the index-maintaining helper so the
      // sessionId→clients reverse index stays in sync. Falls back to a bare
      // add for fixtures whose ctx predates the helper.
      if (typeof ctx.transport.subscribeClient === 'function') {
        ctx.transport.subscribeClient(c, sessionId)
      } else {
        // lint-ignore-ws-index-mutation: guarded fixture fallback. This
        // else-branch only runs for legacy test fixtures whose ctx predates the
        // #5563 index-maintaining subscribeClient helper; production always takes
        // the helper path above, so this bare add can't drift the reverse index.
        c.subscribedSessionIds.add(sessionId)
      }
    }
  }
}

/**
 * Resolve a session from a message and client context.
 * Prefers msg.sessionId, falls back to client.activeSessionId.
 * Returns the session entry, or null if not found.
 *
 * If the client has a boundSessionId, enforces that the resolved session
 * matches the binding. Returns null if the binding is violated.
 *
 * @param {object} ctx - Handler context with sessionManager
 * @param {object} msg - Incoming WebSocket message
 * @param {object} client - Connected client state
 * @returns {object|null} Session entry or null
 */
export function resolveSession(ctx, msg, client) {
  // #7344: session-pr-status-handlers.js re-implements this binding check rather
  // than calling in here, because it must distinguish "not authorised" from "not
  // found" (this helper collapses both to null) and must check authority first.
  // A change to the binding rule below needs mirroring there.
  const sid = msg.sessionId || client?.activeSessionId

  // Enforce session token binding: a bound client can only resolve its own
  // session. If a specific sid was requested and it doesn't match, reject.
  if (sid && client && isBoundClient(client) && client.boundSessionId !== sid) {
    return null
  }

  // Delegate to sessionManager — its getSession handles null/undefined sid
  // (real SessionManager returns null, cliSession adapter returns default entry).
  return ctx.sessions?.sessionManager?.getSession(sid) ?? null
}

/**
 * Send a `session_error` envelope to a WebSocket client (#4773, #4809).
 *
 * All `ctx.transport.send(ws, { type: 'session_error', message })` sites across the
 * handler modules build the same two-field payload by hand. Centralising the
 * shape here means a future schema tweak (adding `code`, `recoverable`,
 * `sessionId`, etc.) lands in one place instead of being scattered across
 * every handler. As of #4809 only ~11 deliberate-soft-fallback sites remain
 * in src/handlers/ — every one of them carries an extra field beyond
 * `message` (the `input_conflict` category, the SESSION_TOKEN_MISMATCH
 * `buildSessionTokenMismatchPayload` spread, or the create-session `code`
 * field) so they cannot use this helper without extending its signature.
 *
 * Routed through `ctx.transport.send` rather than `ws.send` so it stays compatible
 * with the existing handler tests (which monkey-patch `ctx.transport.send` and
 * inspect the captured payloads). In production both surfaces ultimately
 * call `ws.send(JSON.stringify(msg))` via WsServer._send, so behaviour is
 * identical.
 *
 * @param {WebSocket} ws - Target WebSocket connection
 * @param {object} ctx - Handler context with `send(ws, msg)`
 * @param {string} message - Human-readable, user-facing error message
 */
export function sendSessionError(ws, ctx, message) {
  if (!ws || !ctx || typeof ctx.transport?.send !== 'function') return
  ctx.transport.send(ws, { type: 'session_error', message })
}

/**
 * Resolve a session and emit a canonical "No active session" error on miss (#4773).
 *
 * Wraps the 13-times-verbatim handler pattern:
 *
 *   const entry = resolveSession(ctx, msg, client)
 *   if (!entry) {
 *     ctx.transport.send(ws, { type: 'session_error', message: 'No active session' })
 *     return
 *   }
 *
 * Returning `null` on miss (after emitting the envelope) preserves the
 * existing call-site idiom — callers stay `if (!entry) return`. On a hit
 * the helper is a pure pass-through to `resolveSession`, including its
 * session-token-binding enforcement (a bound client asking for a different
 * session resolves to `null` and triggers the same error envelope, matching
 * the pre-refactor behaviour).
 *
 * @param {WebSocket} ws - Target WebSocket connection for the error envelope
 * @param {object} ctx - Handler context with sessionManager + send
 * @param {object} msg - Incoming WebSocket message
 * @param {object} client - Connected client state
 * @returns {object|null} Session entry on hit, null after emitting on miss
 */
export function resolveSessionOrError(ws, ctx, msg, client) {
  const entry = resolveSession(ctx, msg, client)
  if (!entry) {
    sendSessionError(ws, ctx, 'No active session')
    return null
  }
  return entry
}

/**
 * Capability-gate the bound session's provider before invoking a method (#4773).
 *
 * Wraps the 6-times-repeated handler pattern:
 *
 *   if (typeof entry.session.setX !== 'function') {
 *     ctx.transport.send(ws, { type: 'session_error',
 *       message: 'This provider does not support X' })
 *     return
 *   }
 *
 * Returns `true` when the method is callable so the caller can proceed,
 * `false` (after emitting the `session_error` envelope) otherwise. The
 * helper also defends against a missing `entry` / `entry.session` so call
 * sites don't need a second null-check before reaching the gate.
 *
 * @param {WebSocket} ws - Target WebSocket connection for the error envelope
 * @param {object} ctx - Handler context with `send(ws, msg)`
 * @param {object|null} entry - Session entry from resolveSession[OrError]
 * @param {string} method - Method name to probe on entry.session
 * @param {string} message - Human-readable capability-gate error message
 * @returns {boolean} true if method is callable, false after emitting on miss
 */
export function requireSessionMethod(ws, ctx, entry, method, message) {
  if (!entry || !entry.session || typeof entry.session[method] !== 'function') {
    sendSessionError(ws, ctx, message)
    return false
  }
  return true
}

/**
 * Send a structured error response to a WebSocket client.
 * Use in handler catch blocks so the client can clear loading state
 * and surface a user-facing message instead of silently spinning.
 *
 * Optionally accepts a `data` object whose own enumerable fields are merged
 * onto the wire payload alongside the canonical four (#3538). Use this to
 * attach structured context — e.g. `actualAuthor` on `INVALID_AUTHOR` — so
 * dashboard clients can branch on `code` and read fields directly instead of
 * regex-parsing the human-readable `message`. Canonical fields always win:
 * `data` keys named `type`/`requestId`/`code`/`message` are ignored, so a
 * misbehaving caller cannot spoof the wire shape.
 *
 * #5632: routes through the encryption-aware transport when a handler `ctx`
 * is supplied. `sendError` emits a plaintext `{ type: 'error' }` frame, and the
 * client's post-handshake plaintext guard (connection.ts) closes the socket on
 * any non-`encrypted` frame that isn't a handshake frame once E2E encryption is
 * established. Passing `ctx` makes the error go out through `ctx.transport.send`
 * (→ WsServer._send → the per-client encrypting sender), so a post-handshake
 * error is encrypted (the client decrypts it normally) and a pre-handshake one
 * stays cleartext (the client's guard is inactive while encState is null —
 * correct). When `ctx` is absent (pre-auth call sites with no handler context,
 * e.g. pairing rejectIfBound) we fall back to the raw `ws.send`; those paths run
 * before encryption is established, so cleartext is correct there too.
 *
 * @param {WebSocket} ws - Target WebSocket connection
 * @param {string|null} requestId - Correlating request ID (may be null)
 * @param {string} code - Machine-readable error code (e.g. 'HANDLER_ERROR')
 * @param {string} message - Human-readable error description
 * @param {object} [data] - Optional structured fields merged into the payload
 * @param {object} [ctx] - Handler context; when present routes via
 *   `ctx.transport.send` so the frame is encrypted for post-handshake clients
 */
export function sendError(ws, requestId, code, message, data, ctx) {
  if (!ws || ws.readyState !== 1) return
  const payload = { type: 'error', requestId: requestId ?? null, code, message }
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    for (const [key, value] of Object.entries(data)) {
      // Canonical fields are reserved — never let a caller clobber them.
      if (key === 'type' || key === 'requestId' || key === 'code' || key === 'message') continue
      // #3578: block prototype-pollution keys. event-normalizer.js applies
      // the same guard. sendError is a generic utility that may end up
      // called with partially user-derived data, so harden defensively even
      // though no current caller passes untrusted input.
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue
      payload[key] = value
    }
  }
  // #5632: prefer the encryption-aware transport so post-handshake errors are
  // encrypted; fall back to raw send for pre-auth call sites without a ctx.
  // #5702 (8a): guard both sends. A throw here (e.g. a torn-down socket) would
  // otherwise escape an error-reporting path — which often runs from a catch
  // block — and could mask the original failure or take down the caller. The
  // error frame failing to reach a half-open client is itself non-fatal, so we
  // log and move on rather than rethrow.
  if (ctx && typeof ctx.transport?.send === 'function') {
    try {
      ctx.transport.send(ws, payload)
    } catch (err) {
      log.warn(`sendError: transport send failed for ${payload.code || 'error'}: ${String(err?.message || err)}`)
    }
    return
  }
  try {
    ws.send(JSON.stringify(payload))
  } catch (err) {
    log.warn(`sendError: raw send failed for ${payload.code || 'error'}: ${String(err?.message || err)}`)
  }
}

// Issue #2912: every handler that rejects with SESSION_TOKEN_MISMATCH used to
// build its own ad-hoc payload — some included boundSessionId/boundSessionName
// (PR #2911 for create_session + resume_conversation), some included only
// `code` and `message`. Clients branching on `code === 'SESSION_TOKEN_MISMATCH'`
// therefore saw divergent shapes depending on which handler rejected them.
// Centralise the shape here so every call site produces the same four fields.
export const SESSION_TOKEN_MISMATCH_DEFAULT_MESSAGE = 'Not authorized to access this session'

/**
 * Build the canonical SESSION_TOKEN_MISMATCH error payload fields.
 *
 * Always returns `{ code, message, boundSessionId, boundSessionName }` so
 * clients can rely on the shape regardless of which handler rejected. When
 * the bound session is still resolvable via `sessionManager`, `boundSessionName`
 * is the session's name; when the binding is stale or no sessionManager is
 * available, it is `null`. When the client has no bound session at all (the
 * HTTP fallback path), both `boundSessionId` and `boundSessionName` are `null`.
 *
 * @param {object} opts
 * @param {object|null} [opts.sessionManager] - Session manager for name lookup (optional)
 * @param {string|null|undefined} [opts.boundSessionId] - The client's bound session id
 * @param {string} [opts.message] - Human-readable error message
 * @returns {{code: string, message: string, boundSessionId: string|null, boundSessionName: string|null}}
 */
export function buildSessionTokenMismatchPayload({
  sessionManager = null,
  boundSessionId = null,
  message = SESSION_TOKEN_MISMATCH_DEFAULT_MESSAGE,
} = {}) {
  // #9116: a principal's sentinel binding is never serialized: it reads as no binding.
  const normalisedBoundId = publicBoundSessionId(boundSessionId)
  let boundSessionName = null
  if (normalisedBoundId && sessionManager && typeof sessionManager.getSession === 'function') {
    const entry = sessionManager.getSession(normalisedBoundId)
    boundSessionName = (entry && typeof entry.name === 'string') ? entry.name : null
  }
  return {
    code: 'SESSION_TOKEN_MISMATCH',
    message,
    boundSessionId: normalisedBoundId,
    boundSessionName,
  }
}
