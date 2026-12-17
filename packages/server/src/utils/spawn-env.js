/**
 * buildSpawnEnv — construct the environment object for a child CLI process.
 *
 * Each provider is either:
 *   - "allowlist" mode: only explicitly allowed keys are forwarded. Used for
 *     third-party providers (codex, gemini) so operator secrets
 *     (ANTHROPIC_API_KEY, CHROXY_HOOK_SECRET, arbitrary DB creds, etc.) never
 *     leak into their subprocess environment.
 *   - "denylist" mode: the full parent env is forwarded minus a small set of
 *     keys that would be harmful (ANTHROPIC_API_KEY, plus the chroxy-owned
 *     daemon secrets in CHROXY_SECRET_DENYLIST). Used for the Claude CLI where
 *     the user's full environment is expected to be available.
 *
 * Centralising the pattern here means future providers get safe-by-default
 * env handling automatically.
 *
 * Credential-store fallback (#3855): for provider credential env vars the
 * operator's shell has NOT exported, the value is sourced from the credential
 * store (~/.chroxy/credentials.json, mode 0600). This is what lets a
 * Tauri/launchd GUI launch (cwd=/, minimal PATH, no rc file sourced) spawn a
 * working session from stored credentials alone. Process env always wins, so a
 * shell export overrides the store. The Claude denylist still strips
 * ANTHROPIC_API_KEY (subscription-default behaviour is preserved); only the
 * non-denylisted credential keys are eligible for store injection.
 */
import { resolveCredential, isKnownCredentialKey } from '../credential-store.js'
import { getChroxyHostEnv } from '../chroxy-host-metadata.js'
import { sanitizeClaudeConfigDirEnv } from './claude-config-dir.js'
import { CHROXY_SECRET_DENYLIST, removeChroxySecretsFromEnv } from './chroxy-secret-names.js'

// Standard vars every child process needs for its runtime to function.
// Shell PATH, locale, TERM, TMPDIR, user/home identity.
// Exported (#7319 review) so an allowlist-mode provider that isn't wired
// through the `PROVIDERS`/`buildSpawnEnv` table below (a config-driven,
// per-entry provider like AcpSession, which has no fixed provider-specific
// allowlist to add — the operator's own `env` config IS that allowlist) can
// still start from the same baseline instead of hand-duplicating a
// security-relevant list that would then drift from this one.
export const STANDARD_ALLOWLIST = [
  'PATH',
  'HOME',
  // Windows home/profile identity (#7948). Node's os.homedir() checks
  // USERPROFILE first and only falls back to the Win32
  // GetUserProfileDirectoryW API when it's unset — but allowlist-mode
  // providers are third-party binaries, not guaranteed to go through
  // os.homedir()'s fallback at all: codex (a Rust binary) documents its own
  // home as %USERPROFILE%\.codex (a direct env read), and gemini's Node
  // dependency google-auth-library-nodejs resolves its ADC well-known file at
  // %APPDATA%\gcloud\application_default_credentials.json — unrelated to
  // home-dir resolution entirely. HOMEDRIVE/HOMEPATH is the classic fallback
  // pair some tools use when USERPROFILE itself is absent; LOCALAPPDATA is
  // APPDATA's machine-local sibling used for cache/local config by the same
  // class of Windows tooling. All five are no-ops on POSIX (unset in
  // process.env there), so listing them unconditionally is harmless.
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'USER',
  'LOGNAME',
  'SHELL',
  'TERM',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'LC_COLLATE',
  'LC_MESSAGES',
  'TMPDIR',
  'TMP',
  'TEMP',
  'TZ',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'XDG_RUNTIME_DIR',
  'PWD',
  'OLDPWD',
  'COLUMNS',
  'LINES',
  'COLORTERM',
  'DISPLAY',
  'SSH_AUTH_SOCK',
  'NODE_EXTRA_CA_CERTS',
  // HTTP proxy vars — needed for corporate/enterprise environments where
  // outbound traffic is routed through a forward proxy. Values are typically
  // infrastructure URLs; note that proxy URLs can legally embed credentials
  // (http://user:pass@proxy:8080) — avoid logging these values.
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'all_proxy',
]

// Chroxy-owned daemon credentials (#6311). API_TOKEN is the primary bearer
// token (docs/security/bearer-token-authority.md §1/§3). CHROXY_INGEST_SECRET
// (#8113) is the ingest bearer (§6). The daemon does not use
// CHROXY_INGEST_SECRET itself: it provisions the ingest file and reads it back
// from disk (event-ingest.js) and never assigns the name into its own
// environment; the standalone emitters accept the variable
// (packages/claude-hooks/src/config.js), and no child the daemon starts is one
// of those emitters. The narrowly-scoped per-session CHROXY_HOOK_SECRET is
// passed explicitly via `extras` instead.
//
// How these names are kept out of child processes:
// - `startCliServer` captures `API_TOKEN` and removes both names from the
//   daemon's own environment as its first statement (`takeStartupSecrets`).
// - `Supervisor.start()` removes them from the supervisor's own environment
//   once it has captured the token; it hands `API_TOKEN` to its forked child
//   explicitly, and the child removes it again at startup.
// - `resolveBinary` (utils/resolve-binary.js), whose `git` lookup runs while
//   the module graph loads, gives its lookup process an environment without
//   them, and `daemon-commit.js` filters them from its own `git` environment.
// - These builders drop them from the copy they hand to a child: buildSpawnEnv
//   (allowlist-mode providers exclude them by omission; denylist-mode claude
//   and claude-sdk strip them), the claude-tui PTY spawn path
//   (claude-tui-session.js), the BYOK in-process Bash/Grep tool shell
//   (byok-tool-executor.js, #8113), the user-shell PTY, the MCP-server and
//   statusline child-env builders, `buildClaudeLaunchEnv` and the compose
//   environment of the docker backend.
// - checkpoint-manager.js strips only the per-session names
//   (CHROXY_INHERITED_SESSION_ENV) from its copy and relies on the daemon-wide
//   removal above. ws-file-ops/git.js and ws-file-ops/reader.js pass the
//   daemon's environment through unchanged (it no longer holds the names after
//   startup). The roster test lists the three as exempt.
// - Not covered by this removal: the `start` command's startup checks, which
//   run before `startCliServer`. Of those, the version and login probes of
//   `claude`, `cloudflared` and the provider binaries go through
//   `buildClaudeLaunchEnv` and the binary lookups go through `resolveBinary`,
//   so both drop the names; their system-tool checks (for example the macOS
//   `xattr` and `spctl` checks and the keychain probe, `keychainHealth` in
//   keychain.js, which starts `security` on macOS, `which secret-tool` on
//   Linux and PowerShell on Windows) start with the daemon's full environment.
// The names and `removeChroxySecretsFromEnv` live in utils/chroxy-secret-names.js
// (no imports) and are re-exported here.
export { CHROXY_SECRET_DENYLIST, removeChroxySecretsFromEnv }

// Chroxy per-SESSION env that must never reach a spawned child by AMBIENT
// INHERITANCE — only when THIS session's own builder explicitly (re-)sets it
// for its own child (#7360). Distinct from CHROXY_SECRET_DENYLIST above
// (never reaches ANY child, full stop): CHROXY_HOOK_SECRET and CHROXY_PORT
// are legitimately handed to a hook-consuming child (cli-session.js's
// `extras`, claude-tui-session.js's `_buildPtyEnv` when permissions are
// enabled) — but only THIS session's own freshly-generated/assigned values.
//
// A full-parent-env copy (`{ ...process.env }`) otherwise forwards whatever
// the DAEMON PROCESS ITSELF happened to inherit — e.g. this daemon was
// launched from inside another chroxy session (nested chroxy), or a
// developer's shell still exports a prior session's values — into a child
// that has no use for a FOREIGN session's hook secret: without hooks (or
// with a different session's hooks), the child gains nothing from the key
// and the daemon gains a needless leak surface (#7360's reproduction: a test
// suite run inside a chroxy session inherited the outer session's
// CHROXY_PORT/CHROXY_HOOK_SECRET into every child env it built).
export const CHROXY_INHERITED_SESSION_ENV = [
  'CHROXY_PORT',
  'CHROXY_HOOK_SECRET',
  // #8263: "this is a claude-tui child" is per-session state exactly like the
  // two above. An ambient copy (a daemon launched from inside a TUI child)
  // would make a claude-cli child's legitimate user-level permission hook
  // inert, so every builder strips it and ClaudeTuiSession re-adds its own.
  'CHROXY_TUI_CHILD',
  // #8704: per-session too: set only by a claude-cli session using a per-daemon --settings file.
  'CHROXY_SCOPED_HOOK',
]

/**
 * Strip ambiently-inherited chroxy per-session env from a full parent-env
 * copy, IN PLACE, before a builder re-applies its own session's explicit
 * values. Callers MUST call this BEFORE assigning/merging their own
 * `CHROXY_PORT`/`CHROXY_HOOK_SECRET` (never after) — otherwise the strip
 * would delete the session's own just-assigned value along with any ambient
 * one, which is exactly the E3 mutant `spawn-env-inherited-secrets-roster.
 * test.js` and the per-builder tests pin as a regression.
 *
 * Every builder that copies the full parent env into a spawned child must
 * route through this so a NEW one can't quietly skip it — the roster test
 * enumerates every `{ ...process.env }`-shaped copier under `src/` and
 * requires each to either call this helper or carry a documented exemption.
 *
 * @param {Record<string, string|undefined>} env - mutated in place
 * @returns {Record<string, string|undefined>} the same object, for chaining
 */
export function stripInheritedChroxySecrets(env) {
  for (const key of CHROXY_INHERITED_SESSION_ENV) {
    delete env[key]
  }
  return env
}

// #8262: markers a PARENT Claude Code session exports into the shell it opens.
// A daemon started from inside such a shell inherits them, and a `claude`
// child that sees them believes it is a nested session and turns transcript
// saving OFF ("inherited CLAUDE_CODE_CHILD_SESSION marker"), so `--resume`
// after a restart finds nothing and the model silently forgets earlier turns.
// These identify the PARENT session (its id, host session, attended flag and
// its messaging channel); a chroxy-spawned claude is a top-level session and
// must start with none of them. Deliberately NOT here: auth and config the
// daemon intends to hand on (CLAUDE_CODE_OAUTH_TOKEN, CLAUDE_CODE_ENTRYPOINT,
// CLAUDE_CODE_USE_* routing, CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING, ...).
export const CLAUDE_PARENT_SESSION_ENV = [
  'CLAUDECODE',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_HOST_SESSION_ID',
  'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_BRIDGE_SESSION_ID',
  // The parent's worktree and its write fence would otherwise confine an
  // independent child's file writes to the parent's worktree.
  'CLAUDE_CODE_HOST_WORKTREE',
  'CLAUDE_CODE_HOST_WORKTREE_FENCE',
  'CLAUDE_PID',
]

/**
 * Strip a parent Claude Code session's identity markers from a full
 * parent-env copy, IN PLACE, before it is handed to a spawned `claude`
 * (claude-cli, claude-sdk, claude-tui). See CLAUDE_PARENT_SESSION_ENV.
 *
 * @param {Record<string, string|undefined>} env - mutated in place
 * @returns {Record<string, string|undefined>} the same object, for chaining
 */
export function stripParentClaudeSessionEnv(env) {
  for (const key of CLAUDE_PARENT_SESSION_ENV) {
    delete env[key]
  }
  return env
}

/**
 * A sanitized COPY of `base` for a host-side `claude` launch that has no other
 * env builder (one-shot probes, `claude --remote`, `chroxy resume`, ...): the
 * parent-session markers are removed so the launched claude is a top-level
 * session. Same single roster as every other launch path.
 *
 * @param {Record<string, string|undefined>} [base=process.env]
 * @returns {Record<string, string|undefined>} a new object
 */
export function buildClaudeLaunchEnv(base = process.env) {
  const env = stripParentClaudeSessionEnv({ ...base })
  stripInheritedChroxySecrets(env)
  removeChroxySecretsFromEnv(env)
  return sanitizeClaudeConfigDirEnv(env)
}

const PROVIDERS = {
  codex: {
    mode: 'allowlist',
    // OpenAI credentials + endpoint overrides only. No cross-provider keys.
    providerAllowlist: [
      'OPENAI_API_KEY',
      'OPENAI_BASE_URL',
      'OPENAI_ORG_ID',
      'OPENAI_ORGANIZATION',
      'OPENAI_PROJECT',
      'OPENAI_PROJECT_ID',
    ],
  },
  gemini: {
    mode: 'allowlist',
    // Google/Gemini credentials only.
    providerAllowlist: [
      'GEMINI_API_KEY',
      'GOOGLE_API_KEY',
      'GOOGLE_APPLICATION_CREDENTIALS',
      'GOOGLE_CLOUD_PROJECT',
      'GOOGLE_GENAI_USE_VERTEXAI',
      'GOOGLE_CLOUD_LOCATION',
    ],
  },
  claude: {
    mode: 'denylist',
    // Strip the API key so the CLI uses OAuth/subscription auth instead of
    // burning API credits. All other parent env keys pass through so the
    // user's shell environment is available to Claude Code tools.
    denylist: [
      'ANTHROPIC_API_KEY',
    ],
    // #3855: credential-store keys this provider may pull from the store when
    // the shell hasn't exported them. Scoped to the Claude provider's OWN
    // credential only — never other providers' keys (cross-provider isolation:
    // an OpenAI/Gemini key stored for those providers must not leak into the
    // Claude subprocess env). ANTHROPIC_API_KEY is deliberately excluded so
    // the CLI keeps using subscription/OAuth auth.
    storeInjectKeys: [
      'CLAUDE_CODE_OAUTH_TOKEN',
    ],
  },
  'claude-sdk': {
    mode: 'denylist',
    // The Agent SDK child: `query()` spawns `claude` itself and takes this
    // object as its `env` option. The SDK's own default is the full parent
    // env, and that is kept — everything the user's shell exports is
    // available to Claude Code's tools — minus the chroxy-owned daemon
    // secrets every denylist-mode provider strips (CHROXY_SECRET_DENYLIST,
    // applied below). No ANTHROPIC_API_KEY strip: unlike the stream-json CLI
    // provider, SdkSession accepts an API key as one of its auth sources
    // (SdkSession.resolveAuth), and no credential-store injection either —
    // the SDK child authenticates from the user's own `claude` login.
    denylist: [],
    storeInjectKeys: [],
  },
}

/**
 * Build the env object to pass to child_process.spawn().
 *
 * @param {'codex'|'gemini'|'claude'} provider
 * @param {Record<string, string>} [extras] - provider-specific additions that
 *   override any env passthrough (e.g. CHROXY_HOOK_SECRET for claude,
 *   CI=1 for headless mode, etc.).
 * @returns {Record<string, string>} env object suitable for spawn()
 */
export function buildSpawnEnv(provider, extras = {}) {
  const config = PROVIDERS[provider]
  if (!config) {
    throw new Error(`buildSpawnEnv: unknown provider "${provider}"`)
  }

  if (config.mode === 'allowlist') {
    const env = {}
    const allowed = [...STANDARD_ALLOWLIST, ...config.providerAllowlist]
    for (const key of allowed) {
      if (process.env[key] !== undefined) {
        env[key] = process.env[key]
        continue
      }
      // #3855: env var not exported — fall back to the credential store for
      // the credential keys it manages. resolveCredential() already enforces
      // env > store precedence; here process.env was undefined so a non-null
      // result is necessarily store-sourced.
      if (isKnownCredentialKey(key)) {
        const resolved = resolveCredential(key)
        if (resolved.value) env[key] = resolved.value
      }
    }
    // #6633: inject Chroxy's own host identity (version/channel/git/platform).
    // These are COMPUTED (not passed through from process.env), so they are
    // authoritative and safe for allowlist-mode providers — non-sensitive
    // metadata, never an operator secret. `extras` still wins on any collision.
    return { ...env, ...getChroxyHostEnv(), ...extras }
  }

  // denylist mode: start from full parent env, remove sensitive keys.
  // #6311: always strip the chroxy-owned daemon secrets in addition to the
  // provider's own denylist, so the full-authority API_TOKEN never reaches a
  // denylist-mode child (the parent env is otherwise forwarded wholesale).
  const effectiveDenylist = [...config.denylist, ...CHROXY_SECRET_DENYLIST]
  const parentEnv = { ...process.env }
  for (const key of effectiveDenylist) {
    delete parentEnv[key]
  }
  // #7360: drop any AMBIENTLY-inherited CHROXY_PORT/CHROXY_HOOK_SECRET before
  // `extras` (below) has a chance to reassert THIS session's own values —
  // stripInheritedChroxySecrets must run before the `extras` merge, never
  // after, or a session that DOES set its own port/secret would have them
  // wiped right back out (see the helper's own doc comment).
  stripInheritedChroxySecrets(parentEnv)
  // #8262: denylist mode is the claude family (claude, claude-sdk); none may
  // look like a nested session.
  stripParentClaudeSessionEnv(parentEnv)
  // #8270: claude and chroxy must use the same data dir, so a CLAUDE_CONFIG_DIR
  // the shared resolver would reject is not handed to the child.
  sanitizeClaudeConfigDirEnv(parentEnv)
  // #3855: inject ONLY this provider's own credential-store keys that the
  // shell did not export (e.g. CLAUDE_CODE_OAUTH_TOKEN for claude). Scoped via
  // the per-provider `storeInjectKeys` allowlist so other providers' stored
  // secrets (OPENAI_API_KEY, GEMINI_API_KEY) never leak into this subprocess.
  // ANTHROPIC_API_KEY is excluded from storeInjectKeys AND denylisted, so the
  // CLI keeps using subscription/OAuth auth.
  const denySet = new Set(effectiveDenylist)
  for (const key of config.storeInjectKeys || []) {
    if (denySet.has(key)) continue
    if (!isKnownCredentialKey(key)) continue
    if (parentEnv[key] !== undefined) continue
    const resolved = resolveCredential(key)
    if (resolved.value) parentEnv[key] = resolved.value
  }
  // #6633: Chroxy host identity, computed and authoritative (see allowlist branch).
  // `extras` may carry its own value; the same rule applies to it. An explicit
  // unusable override means "fall back", so it must not let the parent's valid
  // value take its place.
  const safeExtras = { ...extras }
  for (const key of ['CLAUDE_CONFIG_DIR', process.platform === 'win32' ? 'USERPROFILE' : 'HOME']) {
    if (Object.hasOwn(safeExtras, key) && safeExtras[key] !== undefined) {
      sanitizeClaudeConfigDirEnv(safeExtras)
      if (!Object.hasOwn(safeExtras, key)) delete parentEnv[key]
    }
  }
  return { ...parentEnv, ...getChroxyHostEnv(), ...safeExtras }
}
