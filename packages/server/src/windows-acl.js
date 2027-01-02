import { execFileSync } from 'node:child_process'

// Well-known SYSTEM SID — locale-independent (the NAME "SYSTEM" is localized, so
// icacls grants must use the SID form to work on non-English Windows).
const SID_SYSTEM = 'S-1-5-18'
// Absolute System32 dir so `whoami`/`icacls` resolve to the real Windows tools
// regardless of PATH order (a shell like Git Bash puts its own `whoami` first).
const system32 = env => `${env.SystemRoot || env.SYSTEMROOT || env.windir || 'C:\\Windows'}\\System32`

let _cachedUserSid

/**
 * Shared core (#8983): resolve the current user's SID via `whoami /user`. THROWS on
 * any failure (tool error, no SID in the output); the best-effort and fail-closed
 * stampers differ only in what they do with that throw. `exec` is injectable.
 */
function lookupUserSid(exec, env) {
  const out = exec(`${system32(env)}\\whoami.exe`, ['/user', '/fo', 'csv', '/nh'], {
    encoding: 'utf-8',
    windowsHide: true,
    timeout: 5000,
    env: env,
  })
  const m = String(out ?? '').match(/S-1-[0-9-]+/)
  if (!m) throw new Error('no SID in whoami output')
  return m[0]
}

/** Shared core (#8983): strip inheritance and grant Full control to ONLY `sid` + SYSTEM. THROWS on failure. */
function applyOwnerOnlyAcl(exec, filePath, sid, { inherit = false, env } = {}) {
  // A directory's grant carries to files created inside it only with (OI)(CI).
  const access = inherit ? '(OI)(CI)F' : 'F'
  exec(`${system32(env)}\\icacls.exe`, [
    filePath,
    '/inheritance:r',
    '/grant:r', `*${sid}:${access}`,
    '/grant:r', `*${SID_SYSTEM}:${access}`,
  ], { stdio: 'ignore', windowsHide: true, timeout: 5000, env: env })
}

/**
 * The current user's SID (e.g. `S-1-5-21-…`), resolved once via `whoami /user`
 * and cached for the process. SIDs (not account names) are used for icacls so
 * the grant is correct regardless of domain membership or OS display language.
 * Returns null if it can't be resolved (caller then leaves inherited ACLs).
 */
function currentUserSid(env) {
  if (_cachedUserSid !== undefined) return _cachedUserSid
  try {
    _cachedUserSid = lookupUserSid(execFileSync, env)
  } catch {
    // whoami unavailable / failed — leave null; the file keeps inherited ACLs.
    _cachedUserSid = null
  }
  return _cachedUserSid
}

/**
 * Stamp an owner-only DACL on a Windows file (#6644): strip inherited ACEs and
 * grant Full control to ONLY the current user + SYSTEM. This is the NTFS
 * analogue of POSIX 0o600 — without it, files under `%LOCALAPPDATA%` /
 * `~/.chroxy` inherit the parent directory's ACL, which the audit found could
 * include a secondary group able to read the secrets. Best-effort: an icacls
 * failure is logged, not thrown — the file is still written (just at inherited
 * perms), and the caller's write must not fail over a hardening step.
 */
export function stampWindowsAcl(filePath, { env = {}, log = console } = {}) {
  // Real-Windows only: icacls/whoami don't exist elsewhere. The `_isWindowsOverride`
  // seam drives the write/rename path on POSIX CI runners, but must NOT shell out
  // to Windows tools there — those tests inject `_stampAcl` to assert this call.
  if (process.platform !== 'win32') return
  const sid = currentUserSid(env)
  if (!sid) {
    log.warn(`could not resolve current-user SID — leaving inherited ACL on ${filePath}`)
    return
  }
  try {
    applyOwnerOnlyAcl(execFileSync, filePath, sid, { env })
  } catch (err) {
    log.warn(`icacls could not stamp owner-only ACL on ${filePath}: ${err.message}`)
  }
}

/**
 * FAIL-CLOSED variant of {@link stampWindowsAcl} (#8983). Throws when the SID cannot
 * be resolved or icacls fails, instead of leaving the file under the parent's
 * inherited ACL. For callers that rewrite a document which may carry credentials
 * and must not replace an already-restricted file with a broader one
 * (`updateClaudeConfig`). `stampWindowsAcl` keeps its best-effort contract for every
 * other caller. `_exec` / `_onWindows` are test seams so the REAL command assembly
 * and error handling run on a POSIX runner with the tool invocations mocked. An
 * injected `_exec` BYPASSES the process-wide SID cache (neither reads nor writes
 * it), so a mocked failure is never masked by an earlier real or mocked success.
 */
export function stampWindowsAclStrict(filePath, { _exec, _onWindows = process.platform === 'win32', inherit = false, env = {} } = {}) {
  if (!_onWindows) return
  const exec = _exec ?? execFileSync
  let sid = _exec ? null : (_cachedUserSid || null)
  if (!sid) {
    try {
      sid = lookupUserSid(exec, env)
    } catch (err) {
      throw new Error(`could not resolve the current-user SID to stamp an owner-only ACL on ${filePath}: ${err?.message || err}`)
    }
    if (!_exec) _cachedUserSid = sid
  }
  try {
    applyOwnerOnlyAcl(exec, filePath, sid, { inherit, env })
  } catch (err) {
    throw new Error(`icacls could not stamp the owner-only ACL on ${filePath}: ${err?.message || err}`)
  }
}

