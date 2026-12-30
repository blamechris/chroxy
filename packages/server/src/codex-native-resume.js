import { createHash } from 'node:crypto'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { isAbsolute, relative, sep } from 'node:path'

// Native restart continuity is claimed only for Codex versions whose resume contract
// was checked live (#8744). An explicit list, never a range or "at least": a newer
// binary stays usable for fresh sessions but does not claim restore until it is added
// here after a live check. A saved session is restored only by the SAME listed version
// that saved it; a pair across two listed versions was never checked.
export const NATIVE_RESUME_VERIFIED_VERSIONS = Object.freeze(['0.154.0', '0.163.0'])
export const isNativeResumeVersionVerified = v => typeof v === 'string' && NATIVE_RESUME_VERIFIED_VERSIONS.includes(v)
export const NATIVE_RESUME_DRIVER = 'codex-app-server-v1'
// Auto-style modes (they approve for the person) stay unsupported for native restore (#8744).
export const NATIVE_RESUME_PERMISSION_MODES = Object.freeze(['approve', 'plan', 'acceptEdits'])
// Runtime capability and restore admission share the mutable eligibility checks.
export function canResumeNatively(locator, permissionMode) {
  return !!locator && locator.settingsVerified === true && NATIVE_RESUME_PERMISSION_MODES.includes(permissionMode)
}
// `subject` (optional) says which thing an ambiguous code is about; set only where passed.
export function nativeRestoreError(code, message, subject) {
  const err = new Error(`Codex native restore: ${message}`)
  err.code = `CODEX_NATIVE_${code}`
  if (subject !== undefined) err.subject = subject
  return err
}
const fail = (code, message, subject) => { throw nativeRestoreError(code, message, subject) }
const text = v => typeof v === 'string' && v.length > 0 && v.length <= 4096 && !/[\x00-\x1f]/.test(v)
const object = v => v && typeof v === 'object' && !Array.isArray(v)
const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex')

// Stable OS identity only; never a hostname, copied config UUID or rotating key.
export function nativeMachineId() {
  try {
    if (process.platform === 'linux') return readFileSync('/etc/machine-id', 'utf8').trim()
    if (process.platform === 'darwin') {
      const out = execFileSync('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], { encoding: 'utf8', timeout: 3000, maxBuffer: 64 * 1024, stdio: ['ignore', 'pipe', 'ignore'] })
      return /"IOPlatformUUID"\s*=\s*"([^"]+)"/.exec(out)?.[1] || null
    }
  } catch { /* unverified ownership refuses resume */ }
  return null
}
// The digest is persisted (saved ownership is compared on restore), so an ID that a
// Number holds exactly keeps its Number form: JSON.stringify(1234) is not "1234". An ID
// that does not round-trip exactly was rounded by the old Number stat and could collide
// (#9351), so its exact decimal string is used instead. 0n (no inode numbers) stays 0.
const exactId = v => (BigInt(Number(v)) === v ? Number(v) : String(v))
function directoryBinding(path) {
  if (!text(path) || !isAbsolute(path)) fail('OWNERSHIP_UNKNOWN', 'directory ownership cannot be verified', 'directory')
  try {
    const canonical = realpathSync(path), stat = statSync(canonical, { bigint: true })
    if (!stat.isDirectory()) throw new Error('not directory')
    return { path: canonical, binding: digest([canonical, exactId(stat.dev), exactId(stat.ino), Number(stat.uid)]) }
  } catch { return fail('DIRECTORY_UNAVAILABLE', 'the original working directory or native store is unavailable') }
}
export function bindNativeOwnership({ cwd, codexHome, machineId = nativeMachineId(), ownerId = process.getuid?.() } = {}) {
  if (!text(machineId) || ownerId == null) fail('OWNERSHIP_UNKNOWN', 'stable machine and process owner identity could not be verified', 'identity')
  const store = directoryBinding(codexHome), work = directoryBinding(cwd)
  return { hostBinding: digest(['chroxy-native-owner-v1', machineId, String(ownerId), store.binding]), storeBinding: store.binding, codexHome: store.path, cwdBinding: work.binding, cwd: work.path }
}
export function validNativePolicy(policy) {
  if (!object(policy)) return false
  const keys = Object.keys(policy)
  if (policy.type === 'dangerFullAccess') return keys.length === 1
  if (policy.type === 'readOnly') return keys.every(k => ['type', 'networkAccess'].includes(k)) && typeof policy.networkAccess === 'boolean'
  if (policy.type !== 'workspaceWrite') return false
  return keys.every(k => ['type', 'networkAccess', 'writableRoots', 'excludeSlashTmp', 'excludeTmpdirEnvVar'].includes(k)) &&
    ['networkAccess', 'excludeSlashTmp', 'excludeTmpdirEnvVar'].every(k => typeof policy[k] === 'boolean') &&
    Array.isArray(policy.writableRoots) && policy.writableRoots.length <= 128 && policy.writableRoots.every(p => text(p) && isAbsolute(p))
}
const within = (path, root) => { const rel = relative(root, path); return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) }
export function policyNoBroader(current, previous, cwd = null) {
  if (!validNativePolicy(current) || !validNativePolicy(previous)) return false
  if (previous.type === 'dangerFullAccess') return true
  if (current.type === 'dangerFullAccess') return false
  if (current.networkAccess && !previous.networkAccess) return false
  if (current.type === 'readOnly') return true
  if (previous.type !== 'workspaceWrite') return false
  if (!current.excludeSlashTmp && previous.excludeSlashTmp) return false
  if (!current.excludeTmpdirEnvVar && previous.excludeTmpdirEnvVar) return false
  try { return current.writableRoots.every(p => [...previous.writableRoots, ...(cwd ? [cwd] : [])].some(root => within(realpathSync(p), realpathSync(root)))) }
  catch { return false }
}
export function sandboxMode(policy) {
  return { readOnly: 'read-only', workspaceWrite: 'workspace-write', dangerFullAccess: 'danger-full-access' }[policy?.type] || null
}
export function writeBindings(policy, cwd, env) {
  if (policy.type !== 'workspaceWrite') return []
  const roots = [cwd, ...policy.writableRoots]
  if (!policy.excludeSlashTmp) roots.push('/tmp')
  if (!policy.excludeTmpdirEnvVar && env?.TMPDIR) roots.push(env.TMPDIR)
  return [...new Set(roots)].map(directoryBinding).sort((a, b) => a.path.localeCompare(b.path))
}
export function resumeParams(saved) {
  const policy = saved.sandboxPolicy
  if (!validNativePolicy(policy)) fail('POLICY_UNKNOWN', 'saved sandbox rights are not understood')
  return {
    threadId: saved.threadId, cwd: saved.cwd, excludeTurns: true,
    sandbox: sandboxMode(policy), approvalPolicy: saved.approvalPolicy, approvalsReviewer: saved.approvalsReviewer,
    ...(policy.type === 'workspaceWrite' ? { config: { sandbox_workspace_write: {
      writable_roots: [...policy.writableRoots], network_access: policy.networkAccess,
      exclude_slash_tmp: policy.excludeSlashTmp, exclude_tmpdir_env_var: policy.excludeTmpdirEnvVar,
    } } } : {}),
  }
}
// The person-facing sentence for a version that cannot restore: names what saved the
// session, what is running now, and what to do. `servingVersion` undefined means the
// running version is not known yet (checking a saved locator before the handshake).
export function nativeVersionRefusal(savedVersion, servingVersion) {
  const checked = NATIVE_RESUME_VERIFIED_VERSIONS.join(', ')
  const now = text(servingVersion) ? `Codex ${servingVersion}` : 'an unknown Codex version'
  if (servingVersion !== undefined && !isNativeResumeVersionVerified(servingVersion)) {
    const saved = text(savedVersion) ? `this session was saved with Codex ${savedVersion}; ` : ''
    return `${saved}${now} is running now, and this server has only checked saved-session restore on Codex ${checked}. The session's history stays readable; start a new session to continue.`
  }
  const was = text(savedVersion) ? `Codex ${savedVersion}` : 'an unknown Codex version'
  if (!isNativeResumeVersionVerified(savedVersion)) {
    return `this session was saved with ${was}, and this server has only checked saved-session restore on Codex ${checked}. The session's history stays readable; start a new session to continue.`
  }
  return `this session was saved with ${was} but ${now} is running now. Restoring across versions has not been checked, so it was not resumed. The session's history stays readable; start a new session to continue.`
}
// Both versions must be listed AND equal. Throws the refusal above otherwise.
export function assertNativeVersionPair(savedVersion, servingVersion) {
  if (isNativeResumeVersionVerified(savedVersion) && savedVersion === servingVersion) return
  fail('VERSION_UNVERIFIED', nativeVersionRefusal(savedVersion, servingVersion))
}
export function validateLocator(saved, permissionMode, servingVersion, { allowSaferPermissionMode = false } = {}) {
  if (!object(saved)) fail('LOCATOR_MISSING', 'this saved session has no native locator; create a new session explicitly')
  if (JSON.stringify(saved).length > 32 * 1024 || saved.schemaVersion !== 1 || saved.provider !== 'codex' || saved.driver !== NATIVE_RESUME_DRIVER) fail('INCOMPATIBLE', 'saved provider or driver contract is incompatible')
  if (servingVersion !== undefined) assertNativeVersionPair(saved.binaryVersion, servingVersion)
  else if (!isNativeResumeVersionVerified(saved.binaryVersion)) fail('VERSION_UNVERIFIED', nativeVersionRefusal(saved.binaryVersion))
  if (!text(saved.threadId) || !text(saved.cwd) || !text(saved.codexHome) || ![saved.hostBinding, saved.storeBinding, saved.cwdBinding].every(text)) fail('LOCATOR_INVALID', 'saved native identity is incomplete')
  // Approve can resume a thread whose saved Chroxy-side mode was Auto, or
  // the legacy Plan label (Codex's adapter has no separate Plan behavior).
  // Native approvals must still use the same policy and reviewer.
  const safeFallback = allowSaferPermissionMode && permissionMode === 'approve' && ['auto', 'plan'].includes(saved.permissionMode)
  if ((!safeFallback && saved.permissionMode !== permissionMode) || !NATIVE_RESUME_PERMISSION_MODES.includes(permissionMode) || saved.approvalPolicy !== 'on-request' || saved.approvalsReviewer !== 'user') fail('PERMISSION_MISMATCH', 'saved approval authority cannot be retained')
  if (!validNativePolicy(saved.sandboxPolicy) || sandboxMode(saved.sandboxPolicy) !== saved.sandboxMode) fail('POLICY_UNKNOWN', 'saved sandbox policy is unknown')
  if (!object(saved.model) || !text(saved.model.observed) || !text(saved.model.provider) || !(saved.model.requested === null || text(saved.model.requested)) || !object(saved.effort) || !(saved.effort.observed === null || text(saved.effort.observed)) || !(saved.effort.requested === null || text(saved.effort.requested))) fail('SETTINGS_UNKNOWN', 'saved model or reasoning effort is unknown')
  if (!canResumeNatively(saved, permissionMode)) fail('SETTINGS_UNKNOWN', 'a model or effort change was not observed by the native runtime before shutdown')
  if (typeof saved.skillsPrepended !== 'boolean' || !Array.isArray(saved.writeBindings)) fail('LOCATOR_INVALID', 'saved native admission or write ownership is incomplete')
  if (saved.threadTotals !== null && (!object(saved.threadTotals) || Object.values(saved.threadTotals).some(v => !Number.isSafeInteger(v) || v < 0))) fail('LOCATOR_INVALID', 'saved native usage baseline is invalid')
  return saved
}
export function validateEcho(echo) {
  if (!object(echo) || !object(echo.thread) || !text(echo.thread.id) || echo.thread.ephemeral !== false || !text(echo.cwd) || echo.thread.cwd !== echo.cwd || !text(echo.model) || !text(echo.modelProvider) || echo.thread.modelProvider !== echo.modelProvider || !Object.hasOwn(echo, 'reasoningEffort') || !(echo.reasoningEffort === null || text(echo.reasoningEffort)) || !validNativePolicy(echo.sandbox) || echo.approvalPolicy !== 'on-request' || echo.approvalsReviewer !== 'user') fail('ECHO_INVALID', 'native response did not verify identity, settings and approval policy')
  return echo
}
