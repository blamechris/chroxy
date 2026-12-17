import { spawn } from 'node:child_process'
import { resolveStoredCredentialWithMeta } from '../credential-store.js'
import { buildClaudeNativeRouteEnv } from './claude-native-route.js'

/**
 * #9747: the API-key route of ONE `claude-sdk` session.
 *
 * The key comes from the credential store only, is read again for every turn,
 * and is written to the `claude` process through an inherited pipe
 * (CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR). It is never put in an environment:
 * Claude Code hands its own environment to every Bash command, hook and stdio
 * MCP server, so an environment key would reach the transcript, the protocol
 * and persisted history the first time a tool ran `env`.
 * (CLAUDE_CODE_SUBPROCESS_ENV_SCRUB removes it from those children, but also
 * forces the default permission mode, which breaks plan and the other modes.)
 */

const KEY_FD = 3
const ROUTE_CHECK_TIMEOUT_MS = 60_000
const ABORT_KILL_GRACE_MS = 5_000

// Subscription and federation credentials that could compete with the key. The
// rest (other endpoints, cloud providers, bearer tokens, an exported API key)
// is removed by buildClaudeNativeRouteEnv.
export const CLAUDE_API_KEY_ROUTE_FORBIDDEN_ENV = Object.freeze([
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR',
  'CLAUDE_CODE_OAUTH_REFRESH_TOKEN',
  'ANTHROPIC_FEDERATION_RULE_ID',
  'ANTHROPIC_IDENTITY_TOKEN',
  'ANTHROPIC_IDENTITY_TOKEN_FILE',
])

export class ClaudeApiKeyRouteError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'ClaudeApiKeyRouteError'
    this.code = code
  }
}

/**
 * The stored Anthropic key, or a value-free reason there is none. Never falls
 * back to the daemon's environment.
 * @returns {{ value: string, source: 'store' } | { value: null, source: 'unset', reason: string }}
 */
export function resolveStoredAnthropicKey() {
  const { value, error } = resolveStoredCredentialWithMeta('ANTHROPIC_API_KEY')
  if (value) return { value, source: 'store' }
  return {
    value: null,
    source: 'unset',
    reason: error
      ? `The Anthropic API key in Chroxy's credential store could not be read: ${error}`
      : "No Anthropic API key is saved in Chroxy's credential store.",
  }
}

/**
 * Does this SessionManager entry run on the stored key? The session's own
 * other model calls (title, summary, prompt evaluator) must then use it too.
 * Only a CHOSEN connection counts: a default session on a daemon with an
 * exported ANTHROPIC_API_KEY is also on the `api` route, but on that key.
 */
export function usesStoredClaudeApiKey(entry) {
  const connection = entry?.agentConnection
  return entry?.provider === 'claude-sdk'
    && connection?.provenance?.source === 'configured'
    && connection.entitlement?.route === 'api'
}

/** The stored key for one turn. Throws instead of letting the session use another credential. */
export function requireStoredAnthropicKey() {
  const credential = resolveStoredAnthropicKey()
  if (credential.value) return credential.value
  throw new ClaudeApiKeyRouteError(
    'API_CREDENTIAL_MISSING',
    `This session is set to use your Anthropic API key, and it will not use your Claude login instead. ${credential.reason} Save the key in Settings, then send the message again.`,
  )
}

/**
 * The child environment for the route: no competing credential or endpoint, no
 * key, and CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST so that the `env` block of a
 * settings file (which overrides the process environment) cannot replace the
 * credential either.
 */
export function buildClaudeApiKeyRouteEnv(baseEnv = {}) {
  const env = buildClaudeNativeRouteEnv(baseEnv)
  for (const key of CLAUDE_API_KEY_ROUTE_FORBIDDEN_ENV) delete env[key]
  // The Agent SDK names itself here only when the variable is unset. A value the
  // daemon inherited (it was started from a Claude Code session) would report
  // this traffic as Claude Code, which Anthropic's plan credit does not cover.
  delete env.CLAUDE_CODE_ENTRYPOINT
  env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST = '1'
  env.CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR = String(KEY_FD)
  return env
}

/**
 * An Agent SDK `spawnClaudeCodeProcess` that matches the SDK's own local spawn
 * and adds the pipe the key is written to.
 */
export function createKeyedClaudeSpawn(apiKey, { spawnFn = spawn, killGraceMs = ABORT_KILL_GRACE_MS } = {}) {
  return ({ command, args, cwd, env, signal }) => {
    const stdio = ['pipe', 'pipe', 'ignore']
    stdio[KEY_FD] = 'pipe'
    const child = spawnFn(command, args, { cwd, env, signal, stdio, windowsHide: true })
    const pipe = child.stdio?.[KEY_FD]
    // A child that exits before reading closes the pipe (EPIPE); the exit itself
    // is what gets reported.
    pipe?.on('error', () => {})
    pipe?.end(apiKey)
    // The abort signal sends SIGTERM and sets `killed`, after which the SDK does
    // not escalate. A child that ignores SIGTERM must still end.
    const onAbort = () => {
      const timer = setTimeout(() => child.kill('SIGKILL'), killGraceMs)
      child.once('exit', () => clearTimeout(timer))
      timer.unref?.()
    }
    if (signal?.aborted) onAbort()
    else signal?.addEventListener('abort', onAbort, { once: true })
    child.once('exit', () => signal?.removeEventListener('abort', onAbort))
    return child
  }
}

/**
 * Resolve only when Claude Code itself reports the API key as its active
 * credential on Anthropic's own API. Called before the prompt is released, so a
 * CLI that ignored the pipe cannot spend anything on another account.
 */
export async function assertClaudeUsesApiKey(query, { timeoutMs = ROUTE_CHECK_TIMEOUT_MS } = {}) {
  let timer
  let account
  try {
    account = await Promise.race([
      query.accountInfo(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new ClaudeApiKeyRouteError(
          'API_ROUTE_UNVERIFIED',
          'Claude Code did not confirm in time that it is using your Anthropic API key, so the message was not sent. Try again.',
        )), timeoutMs)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
  if (account?.apiKeySource !== 'ANTHROPIC_API_KEY' || account?.apiProvider !== 'firstParty') {
    throw new ClaudeApiKeyRouteError(
      'API_ROUTE_MISMATCH',
      'This session is set to use your Anthropic API key, but Claude Code reported a different credential, so the message was not sent. Check the Claude settings files on this host for an apiKeyHelper or an env block that changes the credential, and run `claude update`.',
    )
  }
}
