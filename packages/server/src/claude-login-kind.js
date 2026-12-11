/**
 * What kind of login will the host `claude` use? (#9659)
 *
 * ONE reader of `claude auth status --json` for everything that needs to answer
 * that question: the doctor's Billing and Claude login rows, claude-tui's native
 * route and pre-spawn probe (argv + runner live here), and the billing label the
 * `claude-sdk` / `claude` providers advertise.
 *
 * Why this exists: `hasClaudeOAuthCreds()` proves that OAuth credentials are
 * PRESENT, not that they are what a session will use. A host that ran
 * `claude auth login --console` keeps those credentials and also holds a Console
 * API key, and `claude auth status` reports `authMethod: "api_key"` with a
 * non-empty `apiKeySource`. Labelling that host "subscription" tells the user a
 * session is included in their plan while it bills an API account.
 *
 * Four kinds, and the fourth is deliberately its own state:
 *   - `subscription` — logged in with claude.ai and no key source
 *   - `api-key`      — logged in with an API key (a Console login, or a key source)
 *   - `logged-out`   — `claude` says it is not logged in
 *   - `unknown`      — binary missing, timeout, unparseable or incomplete output.
 *                      NEVER reported as subscription and NEVER an error that
 *                      blocks a session: callers keep their previous behaviour.
 */
import { execFile } from 'child_process'
import { createLogger } from './logger.js'
import { buildClaudeLaunchEnv } from './utils/spawn-env.js'
import { BILLING_CLASSES } from './billing-class.js'
import { CLAUDE_LOGIN_COMMAND } from './utils/claude-login-command.js'

const log = createLogger('claude-login-kind')

export const CLAUDE_LOGIN_KINDS = Object.freeze({
  SUBSCRIPTION: 'subscription',
  API_KEY: 'api-key',
  LOGGED_OUT: 'logged-out',
  UNKNOWN: 'unknown',
})

/**
 * The ONE argv for `claude auth status` (#8269). The subcommand accepts only
 * `--json`/`--text`/`--help` — `--settings` is rejected ("unknown option": exit 1,
 * empty stdout), which the native route read as NATIVE_LOGIN_REQUIRED on a logged-in
 * host and the pre-spawn probe (#8223) read as an inconclusive no-op. Every caller
 * takes its argv from this one frozen list; each call gets a copy, so a caller
 * that appends to its own argv cannot change the shared base.
 */
const CLAUDE_AUTH_STATUS_ARGS = Object.freeze(['auth', 'status', '--json'])
export function claudeAuthStatusArgs() {
  return [...CLAUDE_AUTH_STATUS_ARGS]
}

/** The one async execFile site (and 5s timeout) for `claude auth status`. */
export function runClaudeAuthStatus({ binary, args, cwd, env }) {
  return new Promise((resolve, reject) => {
    execFile(binary, args, {
      cwd,
      env,
      encoding: 'utf8',
      timeout: 5_000,
      maxBuffer: 64 * 1024,
      windowsHide: true,
    }, (err, stdout, stderr) => {
      if (err && typeof err.code !== 'number') {
        reject(err)
        return
      }
      // #8223: `stderr` rides along so the pre-spawn probe can say WHY it got no
      // JSON (the `--settings` rejection printed "unknown option" there).
      resolve({ status: typeof err?.code === 'number' ? err.code : 0, stdout: stdout || '', stderr: stderr || '' })
    })
  })
}

const UNKNOWN = Object.freeze({
  kind: CLAUDE_LOGIN_KINDS.UNKNOWN,
  authMethod: null,
  apiKeySource: null,
  subscriptionType: null,
})

/** A key source is "present" unless absent, blank or the literal `none`. */
export function hasKeySource(apiKeySource) {
  return typeof apiKeySource === 'string' && apiKeySource.trim() !== '' && apiKeySource.trim().toLowerCase() !== 'none'
}

// Kept short and control-free: it is printed in doctor rows and the dashboard.
export function cleanLabel(value) {
  if (typeof value !== 'string') return null
  const t = value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 80)
  return t === '' ? null : t
}

/**
 * Classify a parsed `claude auth status --json` object.
 *
 * @param {unknown} status
 * @returns {{kind: string, authMethod: string|null, apiKeySource: string|null, subscriptionType: string|null}}
 */
export function classifyClaudeAuthStatus(status) {
  if (!status || typeof status !== 'object' || Array.isArray(status)) return UNKNOWN
  const loggedIn = status.loggedIn === true || status.logged_in === true || status.authenticated === true
  const explicitlyOut = status.loggedIn === false || status.logged_in === false || status.authenticated === false
  const authMethod = cleanLabel(status.authMethod)
  const apiKeySource = hasKeySource(status.apiKeySource) ? cleanLabel(status.apiKeySource) : null
  const subscriptionType = cleanLabel(status.subscriptionType)
  const detail = { authMethod, apiKeySource, subscriptionType }
  if (explicitlyOut) return { kind: CLAUDE_LOGIN_KINDS.LOGGED_OUT, ...detail }
  if (!loggedIn) return UNKNOWN
  // A key source means the session is using a key whatever the method says.
  if (apiKeySource) return { kind: CLAUDE_LOGIN_KINDS.API_KEY, ...detail }
  if (authMethod === 'claude.ai') return { kind: CLAUDE_LOGIN_KINDS.SUBSCRIPTION, ...detail }
  // `api_key`, a Console login, etc. A method this reader does not recognise as
  // either is "could not determine", not a guess in one direction or the other.
  if (authMethod && /api|console|key/i.test(authMethod)) return { kind: CLAUDE_LOGIN_KINDS.API_KEY, ...detail }
  return { kind: CLAUDE_LOGIN_KINDS.UNKNOWN, ...detail }
}

/**
 * Classify raw stdout of `claude auth status --json`. Unparseable output is
 * `unknown`; a logged-out host prints its JSON (exit 1), so callers pass stdout
 * regardless of the exit status.
 */
export function classifyClaudeAuthStatusOutput(stdout) {
  let parsed
  try {
    parsed = JSON.parse(String(stdout || ''))
  } catch {
    return UNKNOWN
  }
  return classifyClaudeAuthStatus(parsed)
}

/** Human wording for a non-subscription login, for the doctor and the dashboard. */
export function describeClaudeLogin(login) {
  const method = login?.authMethod || 'unrecognised method'
  return login?.apiKeySource ? `${method}, key source ${login.apiKeySource}` : method
}

/**
 * Is the credential the SDK reports for a session an API key? The SDK `init`
 * message names its `apiKeySource` (`user` / `project` / `org` / `temporary` for a
 * key, `oauth` for a subscription login); absent, blank, `none` and `oauth` are no key.
 *
 * Deliberately NOT an allowlist of the SDK's enum: everything else counts as a key.
 * The repo already records the CLI's own source strings (`/login managed key`,
 * `ANTHROPIC_API_KEY`, `apiKeyHelper`), which are not in the SDK type, and a source
 * string no one has seen yet is far likelier to be some kind of key than a
 * subscription login. Failing toward "key" can only make a label more cautious;
 * failing toward "no key" would reintroduce the "Included (subscription)" lie.
 */
export function isApiKeySource(apiKeySource) {
  if (!hasKeySource(apiKeySource)) return false
  return apiKeySource.trim().toLowerCase() !== 'oauth'
}

/**
 * Does the credential a session is actually using contradict the billing class
 * it was advertised under? Only the dangerous direction counts: a key in use
 * under a label that promises subscription (or the credit pool).
 */
export function keySourceContradictsBillingClass(apiKeySource, billingClass) {
  return isApiKeySource(apiKeySource)
    && (billingClass === BILLING_CLASSES.SUBSCRIPTION || billingClass === BILLING_CLASSES.PROGRAMMATIC_CREDIT)
}

/**
 * The provider auth block for a host whose saved `claude` login is an API key
 * (#9659). Shared by `claude-sdk` and `claude` (CLI) `resolveAuth`: the
 * subscription label there rested on `hasClaudeOAuthCreds()`, which a Console
 * login also satisfies. `source: 'env'` is the existing "API key" tone for the
 * dashboard's auth list and makes the legacy agent connection read as the `api`
 * route; `envVar` stays null because no variable supplies it.
 *
 * @param {{authMethod?: string|null, apiKeySource?: string|null}} login
 * @param {string[]} envVars
 */
export function apiKeyLoginAuth(login, envVars) {
  return {
    ready: true,
    source: 'env',
    envVar: null,
    envVars,
    hint: `the host claude login is an API key — run \`claude auth logout\` then \`${CLAUDE_LOGIN_COMMAND}\` (claude.ai) to use your subscription`,
    detail: `Anthropic API key (host claude login: ${describeClaudeLogin(login)}) — per-token billing, not your subscription`,
    billingClass: BILLING_CLASSES.API_KEY,
  }
}

/**
 * The daemon's one call to turn the login-kind probe on (#9659). The binary is
 * resolved ONLY through the session manager's verified one-shot gate, asked about
 * the `claude` CLI provider class; this module never resolves or execs a binary on
 * its own. The class lookup happens inside the resolver, so a lookup that throws is
 * a gate refusal (login stays `unknown`), never a daemon-start failure.
 *
 * @param {{ sessionManager: { verifyOneShotExecutable: (ProviderClass: Function) => string },
 *           getCliProviderClass: () => Function, run?: Function, ttlMs?: number, now?: () => number }} opts
 * @returns {Promise<object>} the first refresh (callers may ignore it)
 */
export function enableDaemonClaudeLoginProbe({ sessionManager, getCliProviderClass, ...probeOpts }) {
  enableClaudeLoginProbe({
    resolveBinary: () => sessionManager.verifyOneShotExecutable(getCliProviderClass()),
    ...probeOpts,
  })
  return refreshClaudeLoginKind()
}

// --- Cached, synchronous view for hot paths (provider list, session snapshots) ---
//
// `getProviderAuthInfo` is synchronous and runs on every provider-list build and
// session snapshot, so it must never spawn. It reads this cache. The cache is
// filled by `refreshClaudeLoginKind()` (async, de-duplicated, TTL-limited): the
// daemon enables the real probe once at boot and every Claude provider auth read
// asks for a refresh, which is a no-op inside the TTL (5 minutes). Until the daemon enables
// it (and always in tests) the cache stays `unknown`, so nothing spawns `claude`
// and every caller falls back to its previous label.

// A login changes only when someone runs `claude auth login`, and each refresh is a
// full binary gate plus a spawn, so five minutes is plenty.
const REFRESH_TTL_MS = 5 * 60_000

let probeRunner = null
let cache = { ...UNKNOWN, checkedAt: 0 }
let inFlight = null
let refusalLogged = null

/**
 * Enable the real probe. `resolveBinary` returns the path of the `claude` to exec AFTER the
 * caller's verification gate (it throws on a refusal); this module never resolves or
 * execs a binary on its own. Called once by the daemon at boot; nothing else enables it.
 *
 * @param {{ resolveBinary: () => string, run?: Function, ttlMs?: number, now?: () => number }} opts
 */
export function enableClaudeLoginProbe({ resolveBinary, run = runClaudeAuthStatus, ttlMs = REFRESH_TTL_MS, now = Date.now }) {
  probeRunner = { resolveBinary, run, ttlMs, now }
}

/** The last probed login, without spawning. `unknown` before any probe has finished. */
export function getClaudeLoginKind() {
  return cache
}

/**
 * Re-probe `claude auth status` if the probe is enabled and the cached answer is
 * older than the TTL. Never throws and never rejects: every failure leaves the
 * login `unknown`. Concurrent calls share one spawn.
 */
export function refreshClaudeLoginKind({ force = false } = {}) {
  if (!probeRunner) return Promise.resolve(cache)
  const { resolveBinary, run, ttlMs, now } = probeRunner
  if (!force && cache.checkedAt && now() - cache.checkedAt < ttlMs) return Promise.resolve(cache)
  if (inFlight) return inFlight
  inFlight = (async () => {
    let login = UNKNOWN
    let binary = null
    try {
      // The caller's gate decides which path may be executed; a refusal throws.
      binary = resolveBinary()
      refusalLogged = null
    } catch (err) {
      // Refused (missing, quarantined, shim, provenance...): spawn nothing. Say so
      // once per distinct reason, not on every refresh.
      const reason = `${err?.code || 'refused'}: ${err?.message || err}`
      if (reason !== refusalLogged) {
        refusalLogged = reason
        log.warn(`claude auth status not run — the binary gate refused (${reason}); billing labels fall back to their defaults`)
      }
    }
    if (binary) {
      try {
        const env = buildClaudeLaunchEnv()
        // The saved login is what is asked about, not an env key. This is only
        // consulted by claude-cli (which strips ANTHROPIC_API_KEY before spawn) and
        // by claude-sdk when neither ANTHROPIC_API_KEY nor CLAUDE_CODE_OAUTH_TOKEN
        // is set, so a key in the daemon env never decides these labels.
        delete env.ANTHROPIC_API_KEY
        const result = await run({ binary, args: claudeAuthStatusArgs(), cwd: undefined, env })
        login = classifyClaudeAuthStatusOutput(result?.stdout)
      } catch (err) {
        log.debug?.(`claude auth status could not be read (${err?.code || err?.message || 'error'}) — login kind unknown`)
      }
    }
    cache = { ...login, checkedAt: now() }
    return cache
  })().finally(() => { inFlight = null })
  return inFlight
}

/** Test seam: forget the probe and the cached answer. */
export function _resetClaudeLoginKindForTests() {
  probeRunner = null
  cache = { ...UNKNOWN, checkedAt: 0 }
  inFlight = null
  refusalLogged = null
}

/** Test seam: set the cached answer directly. */
export function _setClaudeLoginKindForTests(login) {
  cache = { ...UNKNOWN, ...login, checkedAt: Date.now() }
}
