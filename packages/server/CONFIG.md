# Configuration Guide

Chroxy supports configuration from multiple sources with a clear precedence order.

## Precedence Order

Configuration values are resolved in the following order (highest priority first):

1. **CLI flags** - Command-line options passed to `npx chroxy start`
2. **Environment variables** - System environment variables
3. **Config file** - `~/.chroxy/config.json` (created with `npx chroxy init`)
4. **Defaults** - Built-in default values

## The config root (`CHROXY_CONFIG_DIR`)

`~/.chroxy` is the **default** config/state root, not a fixed one.
`CHROXY_CONFIG_DIR` relocates the **entire** root, so **every `~/.chroxy/…` path
in this document — and in every other doc — means `$CHROXY_CONFIG_DIR/…` when the
variable is set.** That covers `config.json`, `credentials.json`, the daemon
identity key, `session-state.json`, `logs/`, `pages/`, `worktrees/`,
`snapshots/`, and the trust ledgers.

```bash
CHROXY_CONFIG_DIR=/mnt/state npx chroxy start   # reads /mnt/state/config.json
```

Three properties are worth knowing before you set it:

- **It must be an absolute path.** A relative value is **refused**, not resolved:
  the daemon warns and falls back to `~/.chroxy`. Because the root is read per
  filesystem call, resolving a relative value would scatter `credentials.json`,
  the identity key and the trust ledgers into whatever directory the daemon
  happened to be launched from — a git working tree, if you ran `chroxy start`
  from a repo. Absoluteness is Node's `path.isAbsolute()`, which on **Windows**
  also accepts a root-relative `\data` or `/data` (no drive letter needed); the
  desktop app matches that rule deliberately rather than using Rust's stricter
  one, since the two disagreeing is itself a split-brain (#7241).
- **It is env-only, and read directly** rather than through the merge layer
  (see [Environment variable names](#environment-variable-names)). It cannot be a
  `config.json` key, because it is what locates `config.json` in the first place.
- **Relocating an existing install does not move your state.** The daemon warns
  at startup, `chroxy doctor` reports it, and the copy is opt-in:

  ```bash
  chroxy config-dir status          # resolved root + anything stranded at ~/.chroxy
  chroxy config-dir migrate --yes   # copy the stranded state forward (never overwrites)
  ```

  The copy is deliberately opt-in: the daemon cannot tell "just relocated, wants
  their state" from "deliberately clean root", and copying an identity key into a
  possibly shared, synced or bind-mounted volume is the operator's call (#7240).

  If the second root is deliberate (an isolated preview daemon beside your real
  `~/.chroxy`), `chroxy config-dir ack` records the entries currently left there
  in `config-dir-ack.json` inside the relocated root, and the startup warning and
  `chroxy doctor` stay quiet about exactly those. It is a snapshot, not a flag:
  an entry whose name was not acknowledged warns again (re-running `ack`
  replaces the snapshot), and an unreadable or malformed file counts as no
  acknowledgement (#7244). Run it with `CHROXY_CONFIG_DIR` set to the relocated
  root; the warning prints the exact command.

Internally the root has exactly one resolver — `configDir()` / `configPath()` in
[`src/config-dir.js`](src/config-dir.js) — and both read the environment **per
call**, because a module-scope `const` freezes at import and silently ignores the
override. That is not hypothetical: it relocated only half the daemon's state for
as long as the copies existed (#7052). A CI lint
(`scripts/lint-config-dir.mjs`) keeps it to one resolver.

Two live resolvers sit outside that lint's walk by design, and both honour the
variable: [`packages/protocol/src/project.ts`](../protocol/src/project.ts) (the
worktrees root) and [`scripts/docker-entrypoint.sh`](../../scripts/docker-entrypoint.sh).
`packages/claude-hooks` is zero-runtime-dependency and cannot import the server's
accessor, so it carries one reviewed copy of the same `||` fallback.

### Default session permissions

Set **Default permissions** in the local Chroxy desktop app under **Settings → Session Defaults**. Chroxy starts with Approve. The choice applies to new sessions when they do not specify a mode. It takes effect for the next session without restarting the daemon. It uses `defaultPermissionMode` in the local `session-defaults.json` preference file under the config root. A session or a Chroxy API request cannot change this preference.

Auto requires the daemon's `allowAutoPermissionMode` opt-in and a provider that supports it. Scoped automation keeps its own explicit permission limits. A reopened or restored session uses its recorded mode when supported, even if session history archiving is disabled. Codex native restart restores can reopen a saved Auto session in Approve under the existing verified native resume checks.

## Configuration Keys

Every key below is a real entry in `CONFIG_SCHEMA`
([`packages/server/src/config.js`](src/config.js)) — that object is the
authoritative list, and anything not in it triggers an `Unknown config key`
warning at startup and is ignored.

The tables are grouped for readability only; every key lives at the **top level**
of `~/.chroxy/config.json` regardless of which group it appears in.

### Core server

| Key | Type | CLI Flag | Environment Variable | Description |
|-----|------|----------|---------------------|-------------|
| `apiToken` | string | - | `API_TOKEN` | Authentication token for clients |
| `replacedTokenHashes` | array | - | - | SHA-256 hashes of tokens replaced by the default config file token; maintained with fallback saves (up to 256 entries) |
| `port` | number | - | `PORT` | Local WebSocket port (default: 8765). Range `1`–`65535`. |
| `host` | string | `--host <address>` | `CHROXY_HOST` | Bind address for the server socket. Unset binds `0.0.0.0` (all interfaces) so the mobile app / LAN clients can reach it. Set to `127.0.0.1` for a loopback-only bind that keeps auth enabled — opt-in defence-in-depth for single-device setups. `--no-auth` always forces loopback regardless of this key. When bound to loopback the mDNS `_chroxy._tcp` advertisement is suppressed (the server is not LAN-reachable). |
| `cwd` | string | `--cwd <path>` | `CHROXY_CWD` | Working directory (CLI mode) |
| `noAuth` | boolean | `--no-auth` | `CHROXY_NO_AUTH` | Disable authentication (localhost only) |
| `externalUrl` | string | - | `CHROXY_EXTERNAL_URL` | Public URL clients should use instead of a Cloudflare tunnel — for operators who front the daemon with their own reverse proxy / VPN / ingress. When set, tunnel startup **and** the supervisor are skipped. Must parse as a URL with an `http:` or `https:` scheme; a malformed value warns at startup. |
| `showToken` | boolean | `--show-token` | `CHROXY_SHOW_TOKEN` | Print the full API token in the terminal connect block instead of a masked prefix. Off by default so a shared screen / recorded terminal doesn't leak the token. |
| `logFormat` | string | `--log-format <format>` | `CHROXY_LOG_FORMAT` | Log output format: `text` (default) or `json`. Any value other than the literal `json` keeps the human-readable text logger. |
| `maxRestarts` | number | `--max-restarts <count>` | `CHROXY_MAX_RESTARTS` | Max consecutive child restarts the supervisor attempts before giving up and exiting (default `10`). Only applies in supervisor mode (the default for `chroxy start` with a tunnel). |
| `terminalDownGraceMs` | number | - | `CHROXY_TERMINAL_DOWN_GRACE_MS` | How long the supervisor keeps serving a terminal `status: "down"` health response (reason `supervisor_gave_up`) after exhausting `maxRestarts`, before exiting — long enough for a polling client to latch the terminal state instead of seeing a bare connection refusal (#6022). Default `15000` (15 s); `0` restores the pre-#6022 exit-immediately behaviour. |
| `noEncrypt` | boolean | `--no-encrypt` | `CHROXY_NO_ENCRYPT` | Disable end-to-end message encryption (dev/testing only). Transport TLS from the tunnel still applies, but message payloads are no longer encrypted between client and daemon. |
| `encryptLocalhost` | boolean | - | `CHROXY_ENCRYPT_LOCALHOST` | Force E2E encryption on loopback connections too, disabling the localhost plaintext bypass unconditionally (#6564). Off by default — the bypass is already auto-disabled whenever a tunnel is active. |
| `tokenExpiry` | string | - | `CHROXY_TOKEN_EXPIRY` | Rotation lifetime for the **primary API token** (`24h`, `7d`, …). When set, the token manager rotates the token on expiry and honours a short grace window for the previous value. Unset (the default) means the primary token never expires. Distinct from `sessionTokenTtl`, which governs *paired device* session tokens. |
| `sessionTokenTtl` | string | - | `CHROXY_SESSION_TOKEN_TTL` | *(default `30d`)* How long a paired device's session token stays valid without reconnecting (#6598). **Sliding** — each successful connect refreshes it, so only an *idle* device expires. A duration string (`30d`, `15d`, `12h`); floored at 5 min. Tokens are persisted encrypted at rest (`~/.chroxy/session-tokens.json`), so they now survive daemon restarts. Longer = fewer re-pairs but a wider stolen-token window; you own the dial. |
| `repos` | array | - | `CHROXY_REPOS` | Explicit list of git repository paths the Control Room surveys and `chroxy worktree gc` sweeps. Unioned with the repos auto-discovered under [`controlRoomRoot`](#control-room) — an explicit entry is never dropped even if it lives outside that root. |

When a replacement token is saved in the default `config.json`, `replacedTokenHashes` records hashes of the tokens it replaces. An exported `API_TOKEN` whose hash is in that list yields to the saved token, however it was set; other exported tokens keep their usual precedence, and files selected with `-c` do not use this list.

### Sessions, history, and limits

| Key | Type | CLI Flag | Environment Variable | Description |
|-----|------|----------|---------------------|-------------|
| `maxSessions` | number | - | `CHROXY_MAX_SESSIONS` | Optional cap on concurrent sessions. Unset (the default) or `0` means no limit. With a cap, creating one past it is rejected with `SESSION_LIMIT_REACHED`. Must be ≥ 1, or `0` for no limit. With no limit, every saved session is restored at startup. |
| `sessionNaming` | string | - | *(unmapped — see [note](#environment-variable-names))* | How a session created without a name is named: `project` (default) gives `<project> <n>` (numbers kept per project in a durable store next to `session-state.json`), `legacy` keeps `Session <n>`. An explicit name always wins; a project that cannot be determined, or a store that cannot be trusted, falls back to the legacy name. Any other value warns at startup and uses `project`. |
| `maxMessages` | number | `--max-messages <count>` | `CHROXY_MAX_MESSAGES` | Messages retained per session before FIFO eviction (default `1000`). |
| `maxHistory` | number | - | `CHROXY_MAX_HISTORY` | Legacy alias for `maxMessages`. `maxMessages` wins when both are set; prefer the canonical key. |
| `maxPayload` | number | `--max-payload <bytes>` | `CHROXY_MAX_PAYLOAD` | WebSocket max message size in bytes. **Effective default `10485760` (10 MB)** — large enough for image / document attachments. Range `1024` (1 KB) – `104857600` (100 MB); values outside it warn at startup. |
| `maxPendingConnectionsPerSource` | number | - | `CHROXY_MAX_PENDING_CONNECTIONS_PER_SOURCE` | How many WebSocket connections one source may hold open before they authenticate. **Default `5`.** A whole number from `1` to `1000`; any other value (`0`, a negative, a fraction, above `1000`) warns at startup and the server uses the default `5`. A source is the client address: the socket address for a direct peer, and the address Cloudflare reports in `CF-Connecting-IP` (else the first `X-Forwarded-For` entry) for a request through the tunnel. A request that arrives on loopback with no proxy header at all is treated as local; all local processes (the dashboard, the CLI and anything else on this machine) share one allowance of this size and are not counted toward the server-wide limit of 20, which applies to every other connection. A refused connection gets `503`. |
| `maxToolInput` | number | `--max-tool-input <bytes>` | `CHROXY_MAX_TOOL_INPUT` | Maximum tool-input size in bytes before the input is truncated and a notice is surfaced in the transcript. Default `262144` (256 KB). |
| `sessionTimeout` | string | `--session-timeout <duration>` | `CHROXY_SESSION_TIMEOUT` | Idle-session timeout as a duration string (`2h`, `30m`). **Disabled by default.** Minimum 30 s; a malformed duration or a sub-30s value warns at startup. This is a plain idle reaper — distinct from the [inactivity safety net](#inactivity-safety-net), which measures silence *within* a running turn. |
| `costBudget` | number | `--cost-budget <dollars>` | `CHROXY_COST_BUDGET` | Per-session cost budget in dollars. Applied independently to each session (not a shared pool across sessions). Warns at 80%, pauses the session at 100%. |
| `summarize` | object | - | `CHROXY_SEMANTIC_TITLES_MODEL`, `CHROXY_SEMANTIC_TITLES_TIMEOUT_MS` *(title path only)* | Optional override for one-shot summarizer calls (#5547): `{ provider?: string, model?: string, titleTimeoutMs?: number }`. `model` makes the sidebar "Summarize & start new session" action use a cheaper model than the target session's own; `provider` is accepted for forward-compat but the one-shot path currently always runs through the SDK provider. `titleTimeoutMs` is read by the semantic-title path — see [Semantic session titles](#semantic-session-titles-featuressemantictitles). Unset ⇒ summarize with the session's own model. |
| `transforms` | array | - | `CHROXY_TRANSFORMS` | Opt-in prompt pre-processing pipeline, as a list of built-in transform names applied in order to each outgoing user message. Built-ins: `contextAnnotation` (prefixes `cwd` / `model` / `git branch` / `platform` as ambient context, skipped for messages under 10 chars) and `voiceCleanup` (strips voice-to-text filler words and normalises punctuation — only fires when the message was flagged as voice input). Empty / unset ⇒ messages pass through unchanged. |
| `sandbox` | object | - | `CHROXY_SANDBOX` | SDK sandbox settings forwarded verbatim to sessions for lightweight in-process isolation. Unset ⇒ no sandbox opts are threaded. Unrelated to the Codex per-session `codexSandbox` wire field and to the Docker/K8s [`environments`](#environments-isolation-and-worktrees) backends. |
| `promptEvaluatorSkipPattern` | string | - | *(unmapped — see [note](#environment-variable-names))* | Per-session regex source (case-insensitive) extending the default skip list used by the prompt evaluator's trivial-message heuristic. See [Prompt evaluator skip heuristic](#prompt-evaluator-skip-heuristic) below. |

### Timeouts

| Key | Type | CLI Flag | Environment Variable | Description |
|-----|------|----------|---------------------|-------------|
| `resultTimeoutMs` | number | - | `CHROXY_RESULT_TIMEOUT_MS` | Per-session **soft-warning** inactivity window in milliseconds. When no SDK / CLI event arrives within this window, the server emits an `inactivity_warning` event (#3899) so clients can render a check-in chip and surface a push notification — the session stays alive. The kill path is `hardTimeoutMs` (below). See [Inactivity safety net](#inactivity-safety-net). Default `1800000` (30 min); range `30000`–`86400000` (30 s – 24 h). |
| `hardTimeoutMs` | number | - | `CHROXY_HARD_TIMEOUT_MS` | Per-session **hard-kill** inactivity window in milliseconds. When `resultTimeoutMs` has already fired and silence continues to this longer threshold, the server emits `permission_expired` for every outstanding permission prompt, force-clears busy state, and emits a generic `error` event with `"Response timed out after <duration> of inactivity"` (#3899). For claude-cli the child is also retired, so its in-flight tool work is terminated and its late output ignored; the next message resumes the conversation in a fresh child (#9287). Default `7200000` (2 h); range `30000`–`86400000` (30 s – 24 h). Must be ≥ `resultTimeoutMs` or the soft warning never fires — validator warns. |
| `streamStallTimeoutMs` | number | - | `CHROXY_STREAM_STALL_TIMEOUT_MS` | Stream-stall recovery window in ms (#4467). Resets on any stream activity from the child; when silence reaches this window *while the session is busy* (claude-cli: not armed while a foreground tool call is in flight, so a long silent build or test is not a stall; the soft warning and `hardTimeoutMs` still apply), the session emits a recoverable error (`code: stream_stall`), clears busy state, and clients can offer a retry. For the claude-cli provider the stalled child is retired (its late output is ignored) and the retry starts a fresh child that resumes the same conversation (#9287). Default `300000` (5 min); range `5000`–`86400000` (5 s – 24 h), or `0` to disable for operators with legitimately long event gaps. |
| `providerStreamStallTimeoutMs` | object | - | `CHROXY_PROVIDER_STREAM_STALL_TIMEOUT_MS` | Per-provider override map for `streamStallTimeoutMs`, keyed by provider id — e.g. `{ "codex": 900000, "gemini": 600000 }`. An entry wins over the global value for sessions on that provider; providers without an entry fall through to the global value. Each entry follows the same `5000`–`86400000`-or-`0` range; a bad entry warns and is dropped (falling back to the global value) rather than failing startup. As an env var, pass JSON: `CHROXY_PROVIDER_STREAM_STALL_TIMEOUT_MS='{"codex":900000}'`. |
| `backgroundShellHardQuiesceMs` | number | - | `CHROXY_BACKGROUND_SHELL_HARD_QUIESCE_MS` | How long a background shell (`Bash` with `run_in_background: true`) may go with **no new output** before the server treats it as finished and **reaps** its liveness tracking, so a finished-but-never-polled command stops pinning the session `running` forever (#5265). Default `14400000` (4 h); range `60000`–`86400000` (60 s – 24 h), or **`0` to disable** hard-reaping (advisory-only, the #5247 behaviour). **Tradeoff:** a genuinely long-running compute that emits no output for hours (and is never polled via `BashOutput`) could have its tracking reaped and the session become idle-timeout-eligible. A noisy long-runner (e.g. a dev server logging within the window) keeps its output-file mtime fresh and is never reaped. Operators running long silent computes should raise this (e.g. 6–8 h) or set `0`. |
| `mcpToolCallTimeoutMs` | number | - | `CHROXY_MCP_TOOL_CALL_TIMEOUT_MS` | Per-call timeout for MCP `tools/call` requests made by BYOK sessions (#4482). Default `30000` (30 s). Range `1000` (1 s) – `600000` (10 min) — below 1 s every realistic MCP server times out, above 10 min the conversation is already lost. Unlike `streamStallTimeoutMs`, `0` is **not** a disable sentinel: any non-positive value warns and the runtime falls back to the 30 s client default. |

### Tunnel and remote access

| Key | Type | CLI Flag | Environment Variable | Description |
|-----|------|----------|---------------------|-------------|
| `tunnel` | string | `--tunnel <mode>` | `CHROXY_TUNNEL` | Tunnel mode: `quick` (default — random Cloudflare URL, no account), `named` (stable hostname, requires a Cloudflare account + `cloudflared login`), `none`, or a `provider:mode` pair such as `cloudflare:named`. Ignored when `--no-auth` or `externalUrl` is in play. |
| `tunnelName` | string | `--tunnel-name <name>` | `CHROXY_TUNNEL_NAME` | Named-tunnel name (requires `cloudflared login`). Only meaningful with `tunnel: "named"`. |
| `tunnelHostname` | string | `--tunnel-hostname <host>` | `CHROXY_TUNNEL_HOSTNAME` | Named-tunnel public hostname, e.g. `chroxy.example.com`. Only meaningful with `tunnel: "named"`. |
| `tunnelConfig` | object | - | `CHROXY_TUNNEL_CONFIG` | Extra provider options spread into the tunnel provider's start call — an escape hatch for `cloudflared` knobs that have no dedicated key. As an env var, pass JSON. See [../../docs/named-tunnel-guide.md](../../docs/named-tunnel-guide.md). |

### Providers and models

| Key | Type | CLI Flag | Environment Variable | Description |
|-----|------|----------|---------------------|-------------|
| `provider` | string | `--provider <name>` | `CHROXY_PROVIDER` | Default session backend. Allowed values: `claude-sdk` (default, #8266), `claude-tui`, `claude-cli`, `claude-channel` (research preview), `gemini`, `codex`, plus `docker-sdk` / `docker-cli` when Docker environments are enabled. The `claude-channel` provider is a research-preview scaffold whose `start()` currently throws — selectable for `chroxy doctor` / registry inspection but not yet runnable (bridge lands in #3954). See [../../docs/providers.md](../../docs/providers.md) for per-provider setup, env vars (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, …), and the capability matrix. |
| `model` | string | `--model <name>` | `CHROXY_MODEL` | Model to use. Provider-specific — e.g. `claude-sonnet-4`/`haiku` for Claude, `gemini-2.5-pro` for Gemini, `gpt-5.4` for Codex. |
| `providers` | array \| object | - | `CHROXY_PROVIDERS` | Two forms. **Array** (legacy, written by `chroxy init`): informational list of provider ids the user opted into. **Object** (#5419): `providers.anthropicCompatible` is an array of config-driven Anthropic-compatible endpoint entries (Z.ai GLM, Moonshot Kimi, MiniMax, LM Studio, llama.cpp, vLLM, OpenRouter, custom) — each entry `{ id, label?, baseUrl, apiKeyEnv?, credentialsKey?, defaultModel, models?, pricing?, contextWindow?, modelDiscovery? }` registers a first-class provider at startup, selectable via `provider` / `--provider <id>`. An entry opts into live model-catalog discovery with `modelDiscovery: { "url": "https://…", "format": "openrouter" }` (`"openai"` for a bare `/v1/models` id list, e.g. LM Studio or vLLM): the discovered catalog feeds the model picker and replaces the static model allowlist for validation — see [Model discovery](../../docs/providers.md#model-discovery). API keys are **never** inlined: `apiKeyEnv` names an env var, `credentialsKey` names a `~/.chroxy/credentials.json` field (mode `0600`); entries carrying literal secrets are rejected. Invalid entries are warned about and skipped; valid siblings still register. The object form carries three more sub-blocks: `providers.openaiCompatible` — the identical entry shape for endpoints that speak the **OpenAI Chat Completions** API instead (OpenAI, OpenRouter, LM Studio, vLLM, llama.cpp, Together, Groq, DeepInfra, custom), where `baseUrl` is an OpenAI API base typically ending in `/v1`; `providers.acp` (#7319, #7320) — an array of config-driven **Agent Client Protocol** agents, each entry `{ id, label?, command, args?, env? }` spawning an arbitrary ACP-speaking agent over stdio with `session/request_permission` bridged through Chroxy's in-process `PermissionManager` and protected-path floor; and `providers.allowAnyModel`, see [Unrestricted provider models](#unrestricted-provider-models-providersallowanymodel). See [Anthropic-compatible endpoints](../../docs/providers.md#anthropic-compatible-endpoints-config-driven), [OpenAI-compatible endpoints](../../docs/providers.md#openai-compatible-endpoints-config-driven), and [ACP agents](../../docs/providers.md#acp-agents-config-driven). |
| `agentConnections` | array | - | *(unmapped — see [note](#environment-variable-names))* | Explicit, non-secret agent routes shown in the existing session-creation provider picker. Each entry is `{ id, label, provider?, runtime, authRoute, accountRef?, credentialKey?, inferenceLocation? }`; see [Agent connections](#agent-connections). |
| `legacyCli` | boolean | `--legacy-cli` | `CHROXY_LEGACY_CLI` | Legacy shorthand that maps to `provider: "claude-cli"` when no explicit `provider` is set. Prefer setting `provider` directly; an explicit `provider` always wins. |
| `codexBinary` | string | - | `CHROXY_CODEX_BIN` | Explicit path of the `codex` client the codex provider launches, instead of the first `codex` on `PATH` (#8609). The config-file value is published to `CHROXY_CODEX_BIN` once at startup by `applyCodexBinaryConfig`, and an env var that is already set wins. See [../../docs/providers.md](../../docs/providers.md). |

### Permissions and security gates

| Key | Type | CLI Flag | Environment Variable | Description |
|-----|------|----------|---------------------|-------------|
| `allowedTools` | array | `--allowed-tools <list>` | `CHROXY_ALLOWED_TOOLS` | Auto-approved tools (CLI mode) |
| `dangerouslySkipPermissions` | boolean | `--dangerously-skip-permissions` | `CHROXY_DANGEROUSLY_SKIP_PERMISSIONS` | Server-wide default for the per-session skip-permissions flag (#4246, #4384). Honoured only by the `claude-tui` provider — spawns claude with `--dangerously-skip-permissions` and elides chroxy's permission hook. Off by default. Legacy alias `skipPermissions` (config key) and `CHROXY_SKIP_PERMISSIONS` (env var) are still honoured for one deprecation window and emit a warning at boot — rename to the canonical key. See [Skip permissions (TUI provider)](#skip-permissions-tui-provider) below. |
| `skipPermissions` | boolean | - | `CHROXY_SKIP_PERMISSIONS` | **Deprecated** alias for `dangerouslySkipPermissions`, kept in the schema so an existing config file still validates cleanly. Setting it emits a rename warning at boot even when the canonical key is also present. See [Skip permissions (TUI provider)](#skip-permissions-tui-provider). |
| `allowAutoPermissionMode` | boolean | - | *(unmapped — see [note](#environment-variable-names))* | Gates the `auto` permission mode (bypass every permission check short of the protected-path / secret-read floor) on every provider that offers it — Claude and, since #8619, Codex app-server. Off by default so fresh installs are secure-by-default: a client that tries to flip to `auto` is rejected with `AUTO_MODE_DISABLED_BY_CONFIG`, and the daemon advertises the gate as `auth_ok.capabilities.autoPermissionMode` so clients disable Auto with that reason. Opting in is a deliberate edit on the dev machine — physical access stands in for real user confirmation. |
| `allowDevcontainerCompose` | boolean | - | `CHROXY_ALLOW_DEVCONTAINER_COMPOSE` | Default `false`. Set to literal `true` in the server owner's `~/.chroxy/config.json` or set `CHROXY_ALLOW_DEVCONTAINER_COMPOSE=1` to allow `docker-byok` to select a Compose stack through a project's devcontainer `dockerComposeFile`. Compose service volumes are not restricted to the project root; enable only for trusted Compose files. Project settings cannot enable this option. Without opt-in, remove `dockerComposeFile` and use a single-container devcontainer, or ask the server owner to configure it. An explicit owner-supplied `composeFile` (BYOK) or `compose` (persistent environment) remains available regardless. The persistent environment manager ignores devcontainer `dockerComposeFile`. |
| `allowDevcontainerBuild` | boolean | - | `CHROXY_ALLOW_DEVCONTAINER_BUILD` | Default `false`. Set to literal `true` in the server owner's `~/.chroxy/config.json` or set `CHROXY_ALLOW_DEVCONTAINER_BUILD=1` to allow `docker-byok` to build an image from a project's devcontainer `build` or legacy `dockerFile`. Enabling this setting trusts the project's build inputs: a writable project can redirect the build context when Docker or BuildKit reads it. Project files and session options cannot enable this setting. Without opt-in, selecting a build fails the launch with an error; ask the server owner to enable the setting for trusted inputs, or use `image` instead. With opt-in, missing or out-of-project build inputs also fail the launch. An explicit owner-supplied image takes precedence. |
| `userShell` | object | - | *(unmapped — see [note](#environment-variable-names))* | Gate for the embedded user-shell terminal, which spawns the operator's `$SHELL` (arbitrary code execution on the dev machine, reachable through the tunnel). `{ enabled?: boolean, requireApproval?: boolean }`, both **off by default** — creating a `user-shell` session is rejected with `USER_SHELL_DISABLED` until `enabled` is literally `true`. `requireApproval: true` additionally demands host-local approval per spawn (#6277). See [Nested config blocks](#nested-config-blocks-at-a-glance). |
| `workspaceRoots` | array | - | *(unmapped — see [note](#environment-variable-names))* | Allowlist of absolute directory paths a session may use as its working directory. When set and non-empty, a session `cwd` must resolve (via `realpath`) inside one of these roots or creation is rejected. When unset/empty, the legacy "must be inside `$HOME`" check applies instead. Paths are compared in the spelling the filesystem reports, so a root typed in another letter case still matches on a case-insensitive volume. The credential-directory deny-list is defence-in-depth and stays active in **both** modes. It recognises a protected directory (the credential entries under `$HOME` and the config directory) by the filesystem object, not by its spelling, so another spelling, a symlink (for example `~/.ssh -> ~/dotfiles/ssh`), or a second mount path that passes through the protected directory itself is covered; a second path to a subdirectory of one (for example a bind mount of `~/.config/gcloud` elsewhere) is not. An entry that is missing or dangling is skipped. An entry or config directory that exists but cannot be checked (and likewise a parent directory of the working directory that cannot be stat'd) makes every session start refuse, whatever its working directory, with a message naming it, until it is fixed or removed. |
| `allowedDockerImages` | array | - | *(unmapped — see [note](#environment-variable-names))* | Allowlist of Docker image patterns `create_environment` may use. Each entry is an exact image name or a prefix pattern such as `mcr.microsoft.com/devcontainers/*`. When set, a client-supplied image must match at least one entry or the request is rejected with `DOCKER_IMAGE_NOT_ALLOWED`. When unset, a built-in default list of common base images applies. |
| `binaryProvenance` | object | - | `CHROXY_BINARY_PROVENANCE`, `CHROXY_BINARY_SIGNATURE_GATE` | Opt-in provenance verification for spawned provider binaries (`claude`, `codex`, `gemini`, `cloudflared`). `mode` (`off`/`warn`/`block`) drives a cross-platform SHA-256 pin ledger; `signatureGate` (boolean) toggles a macOS `spctl` notarization gate. Both OFF by default. See [Binary provenance verification](#binary-provenance-verification) below. |

### Skills

| Key | Type | CLI Flag | Environment Variable | Description |
|-----|------|----------|---------------------|-------------|
| `maxSkillBytes` | number | - | *(unmapped — see [note](#environment-variable-names))* | Per-skill byte cap. Skills exceeding this size are rejected with a sanitised log warning. Default `32768` (32KB). Set to `0` to disable the per-skill cap. |
| `maxTotalSkillBytes` | number | - | *(unmapped — see [note](#environment-variable-names))* | Global skills-context budget. When a session's merged active-skill set exceeds this size, lower-priority skills are dropped first (frontmatter `priority` defaults to 100; ties broken alphabetically). Default `262144` (256KB). Set to `0` to disable the global cap. |
| `providerSkillAllowlist` | object | - | *(unmapped — see [note](#environment-variable-names))* | Per-provider skill allowlist. Object keyed by provider id (e.g. `codex`, `gemini`); each value is an array of skill names that may load for that provider. See [Per-provider skill allowlist](#per-provider-skill-allowlist) below. |
| `trustMismatchMode` | string | - | *(unmapped — see [note](#environment-variable-names))* | One of `warn` or `block`. When set, the server records a SHA-256 hash of every loaded skill on first activation and compares it on every subsequent load. See [Skill content-hash trust](#skill-content-hash-trust) below. Disabled (no hashing) when omitted. |

### Environments, isolation, and worktrees

| Key | Type | CLI Flag | Environment Variable | Description |
|-----|------|----------|---------------------|-------------|
| `environments` | object | `--environments`, `--environment-backend <backend>` | *(unmapped — see [note](#environment-variable-names))* | Container / cluster isolation backends. `enabled` (boolean) turns the feature on; `backend` selects `docker` (default), `k8s`, or `rancher`; `docker`, `k8s`, and `rancher` carry the per-backend connection blocks. An unrecognised `backend` warns and falls back to Docker rather than failing startup. The `--environments` / `--environment-backend` flags layer over a file-configured block rather than replacing it. See the [Kubernetes](#kubernetes-workspace-pvc-environmentsk8sworkspace) sections below and [Nested config blocks](#nested-config-blocks-at-a-glance). |
| `worktreeGc` | object | - | *(unmapped — see [note](#environment-variable-names))* | Garbage collection for orphaned agent worktrees (#5158). `{ autoReap?: boolean, reapIntervalMs?: number, maxLockAgeMs?: number }`. `autoReap` is **off by default**; when on, the daemon reclaims dead-pid-locked worktrees on startup and then every `reapIntervalMs` (default `1800000` / 30 min), clean trees only, never `--force`. `maxLockAgeMs` is an absolute-age fallback for the PID-liveness check — `0` (the default) disables it. The `chroxy worktree gc` CLI is always available for manual / dry-run use regardless of this block. |
| `orphanReap` | object | - | *(unmapped — see [note](#environment-variable-names))* | Orphaned-child reaper (#7606). `{ enabled?: boolean, sweepIntervalMs?: number, minAgeMs?: number }`. `enabled` is **on by default**: the daemon periodically `SIGKILL`s processes that are reparented to pid 1, owned by the daemon's uid, older than `minAgeMs` (default `600000` / 10 min) and whose working directory is inside chroxy's own session-worktree root — work a dead session left running (the kill sites already reap a session's process tree; this is the backstop for a daemon crash or a child that outlived a force-exit). Sweeps every `sweepIntervalMs` (default `300000` / 5 min). POSIX only; a no-op on Windows. |
| `sessionArchive` | object | - | *(unmapped — see [note](#environment-variable-names))* | Provider-neutral session archive. `{ enabled?: boolean, maxEntries?: number, maxAgeDays?: number, maxMegabytes?: number }`. When a session leaves the live set (closed, idle-timed-out, stale at boot, or a dismissed / expired failed restore) the history chroxy itself holds is kept as a gzip record under `archive/` next to the session-state file (directory `0700`, files `0600`), so a Codex / Gemini / BYOK session — which cannot be resumed — stays **readable** (paged, read-only) from Control Room. It resumes nothing. `enabled` is **on by default**; turning it off stops new records only and retention still deletes old ones. Retention deletes the oldest records first: older than `maxAgeDays` (default `30`), beyond `maxEntries` (default `100`, at most `1000` — a larger value warns and is clamped), then until the total is within `maxMegabytes` (default `256`). An invalid value warns and falls back to the default. At boot a session last active more than 24 hours ago is not restored: it leaves the live list, archived unless archiving is off. A session with **no history** (for example the startup `Default`) has nothing to archive, so it is restored at any age instead, like a recent session (#8870). The same four values are editable from dashboard **Settings → Session archive** (primary client only): a change is validated like this block (a `maxEntries` above `1000` is rejected there, not clamped), saved to this file and applied **without a restart** — retention re-runs at once — and turning archiving off can also delete every existing archive (#8869). |
| `sessionCi` | object | - | *(unmapped — see [note](#environment-variable-names))* | CI-completion watching for the pull request a session opened (#7424). `{ watch?: boolean, wakeAgent?: boolean, wakeOnBackgroundStop?: boolean, intervalMs?: number, discoveryIntervalMs?: number, maxSurveysPerTick?: number, maxConsecutiveWakes?: number }`. `watch` is **on by default**: one sweep (never a timer per session) surveys each session's PR through your own `gh` every `intervalMs` (default `60000`) while a run is in flight, and every `discoveryIntervalMs` (default `300000`) otherwise. When a run settles — `pending === 0`, not merely "green" — it fires a `ci_complete` notification and, unless `wakeAgent` is `false`, wakes the session with one daemon-authored line: typed into the prompt of an idle claude-tui session, or delivered as a user turn (queued when the session is busy) to a provider that takes daemon turns, `claude-sdk` included. Set `watch: false` for a host that must make no background GitHub calls. A run that starts and finishes between two sweeps is missed rather than reported late. `maxSurveysPerTick` (default `4`, clamped to an integer ≥ 1) caps how many sessions one sweep pass surveys — the escape hatch for sweep contention on a many-session daemon (#7436). `maxConsecutiveWakes` (default `3`, floored to an integer ≥ 1) bounds the wake → push → CI → wake loop (#8326): after that many daemon wakes into one session with no user-typed input between (typing in chat or the terminal pane resets the count; a daemon-authored wake does not), the next wake is refused with outcome `wake-cap` and logged, while the `ci_complete` push notification still goes out. The count is in-memory, per session, and starts at 0 after a daemon restart. Mailbox and scheduler/orchestration turns are neither counted nor capped. `wakeOnBackgroundStop` (#9808): a `claude-sdk` turn that ended with background subagents or shells stopped is followed by one daemon-authored turn that names what was stopped and says to run it in the foreground; it is sent at most once in a row, never after you stopped the turn, never into a session a scheduler or orchestration run is driving, and is refused in the same cases as the CI wake. An explicit `true` or `false` wins; when it is not set the follow-up is on unless `wakeAgent` is `false`, and a value that is not a boolean (for example the string `"false"`) counts as not set and draws a config warning. It is read once when the daemon starts, so a change needs a restart. The `wakeAgent` fallback means an operator who turned daemon-typed turns off does not get this one by surprise. `maxConsecutiveWakes` does not count it, and it does not need to: the follow-up is sent at most once in a row, and a turn the follow-up itself started never gets another. |

### Control Room

| Key | Type | CLI Flag | Environment Variable | Description |
|-----|------|----------|---------------------|-------------|
| `controlRoomRoot` | string | - | `CHROXY_CONTROL_ROOM_ROOT` | Filesystem root the Host Status survey scans for auto-discovered git repos (#5172). The discovered set is unioned with explicit [`repos`](#core-server) entries. Defaults to `~/Projects`. |
| `controlRoomRunnerRoot` | string | - | `CHROXY_RUNNER_ROOT` | Filesystem root the self-hosted GitHub Actions runner survey scans for runner installs — directories containing a `.runner` config (#5253). Defaults to `~/github-runners`. |
| `controlRoomRunnerIncludeGithub` | boolean | - | `CHROXY_RUNNER_INCLUDE_GITHUB` | Whether the runner survey enriches each runner with GitHub's view (online / busy / labels) via `gh api` (#5260). Default `true`. Set `false` for a faster local-only survey, or on hosts where `gh` isn't authenticated. |
| `controlRoomContainersIncludeStats` | boolean | - | `CHROXY_CONTAINERS_INCLUDE_STATS` | Whether the containers survey runs the `docker stats` enrichment (#6133). Default `true`. Set `false` for an inventory-only survey on a slow or socketless Docker. |
| `controlRoomRepoMemoryBin` | string | - | `CHROXY_REPO_MEMORY_BIN` | Explicit path to the `repo-memory` binary the Integrations survey shells out to (#5499). When unset the survey probes `PATH` with `which repo-memory` once per snapshot — set this on hosts where the daemon runs under a GUI/launchd `PATH` that misses npm globals. |

### Notifications, billing, and opt-in features

| Key | Type | CLI Flag | Environment Variable | Description |
|-----|------|----------|---------------------|-------------|
| `notifications` | object | - | *(unmapped — see [note](#environment-variable-names))* | Settings for [Discord](#discord-notifications-notificationsdiscord), [ingested-event forwarding](#ingested-event-forwarding-notificationsingest) and [session signals](#session-signal-relay-notificationssessionsignals). |
| `billing` | object | - | *(unmapped — see [note](#environment-variable-names))* | Monthly programmatic-credit budget meter (#5665). `creditTier` (`pro` \| `max5x` \| `max20x`), `monthlyCreditBudgetUsd` (a raw USD cap that wins over the tier preset), `budgetWarningPercent` (1–100, default `80`), plus the #5828 canary knobs `egressCheck` (boolean, default off — an outbound public-IP lookup that warns when a subscription-billed provider runs from a cloud host) and `datacenterPrefixes` (extra IPv4 prefixes merged into the built-in datacenter classifier). See [Nested config blocks](#nested-config-blocks-at-a-glance). |
| `features` | object | - | `CHROXY_ENABLE_IDE`, `CHROXY_ENABLE_ORCHESTRATION`, `CHROXY_ENABLE_SCHEDULER`, `CHROXY_SEMANTIC_TITLES` | Opt-in feature flags, all **off by default** and all fail-closed — only a literal `true` in config (or a literal `"1"` in the env) enables one. `ide` (IDE navigation surface, epic #6469), `orchestration` (delegation harness, epic #6691), `scheduler` (headless execution of scheduled tasks, #6865), and `semanticTitles` (model-generated session titles, #6764 — `CHROXY_SEMANTIC_TITLES=0` also force-*disables*). Full inventory in [Opt-in features](#opt-in-features-features); the title flag has its own section under [Semantic session titles](#semantic-session-titles-featuressemantictitles). Each env var is read directly by its feature gate, so it overrides config regardless of the merge layer. |
| `orchestration` | object | - | `CHROXY_ORCHESTRATION` | Tuning for the orchestration engine, which only runs when `features.orchestration` is on. `maxParallelWorkers` (default `2`), `reserveSessions` (`1`), `maxCommitteeIterations` (`4`), `maxParseRetries` (`2`), `turnTimeoutMs` (`1800000` / 30 min), `diff: { maxBytes: 65536, maxFileBytes: 8192 }`, `bash: { implementAllowlist: [] }`, and `roles` (per-role provider/model overrides). Declared in the schema so a configured block doesn't trip the misleading "unknown key" warning. See [`docs/design/orchestration/`](../../docs/design/orchestration/README.md). |

### Env-only settings

| Key | Type | CLI Flag | Environment Variable | Description |
|-----|------|----------|---------------------|-------------|
| _(env-only)_ | string | - | `CHROXY_CONFIG_DIR` | Absolute path to the config/state root, replacing the `~/.chroxy` default for **all** daemon state — see [The config root](#the-config-root-chroxy_config_dir). Cannot be a `config.json` key: it is what locates `config.json`. A **relative** value is refused with a warning and falls back to the default, rather than being resolved against the daemon's cwd. Relocating an existing install leaves state behind at `~/.chroxy`; `chroxy config-dir status` reports it and `chroxy config-dir migrate --yes` copies it forward. |
| _(env-only)_ | number | - | `CHROXY_DIAGNOSTICS_RATE_LIMIT` | Per-source-IP request cap on `GET /diagnostics` over a 60 s sliding window (#3737). The endpoint reads the on-disk log tail and iterates every session per call, so it is rate-limited to protect against a stolen-token tight loop. Default `12` requests/min with a 4-request burst. Set the env var to an **integer ≥ 1** to raise or lower that per-window cap (the rate limiter's own `maxMessages` option — unrelated to the `maxMessages` config key above); the burst auto-derives as `max(1, floor(N/3))`. Invalid values (non-integer, < 1, NaN) silently fall through to the default — including sub-integer values like `0.5`, which are rejected outright (truncating to `0` would otherwise raise the limit via RateLimiter's `\|\|` fallback). No `config.json` key is exposed; this setting is intentionally env-only. Overshoot returns `429` with a `Retry-After` header and a JSON body `{ "error": "rate limited", "retryAfterMs": <ms> }`. |
| _(env-only)_ | boolean | - | `CHROXY_DISABLE_UPDATE_CHECK` | Skips the non-blocking background check of `registry.npmjs.org` for the latest published version that `WsServer` otherwise fires once on construction (#7265). Set it to the literal `1` to disable. Primarily a test-harness switch — `packages/server/tests/_setup.mjs` sets it for the whole suite so tests never make that outbound request — but it is a legitimate operator escape hatch too, e.g. on an egress-restricted or offline host. No `config.json` key is exposed. |

### Environment variable names

Two different mechanisms put an environment variable in the tables above, and
they are worth telling apart.

**1. Merge-layer overrides.** `mergeConfig` looks every schema key up in the
environment and, if present, that value wins over the config file. The name comes
from `envKeyForConfig()` in
[`packages/server/src/config.js`](src/config.js) — most keys have an **explicit**
entry there (`port` → `PORT`, `controlRoomRunnerRoot` → `CHROXY_RUNNER_ROOT`, …).

**2. Direct reads.** Some settings are read straight out of `process.env` by the
helper that consumes them, bypassing the merge layer entirely:
`CHROXY_ENABLE_IDE` / `CHROXY_ENABLE_ORCHESTRATION` / `CHROXY_ENABLE_SCHEDULER` /
`CHROXY_SEMANTIC_TITLES` (the four [`features` gates](#opt-in-features-features)),
`CHROXY_SEMANTIC_TITLES_MODEL` /
`CHROXY_SEMANTIC_TITLES_TIMEOUT_MS` (which override *specific fields* of
`summarize` on the title path only — they are not a general override for the
`summarize` object), and `CHROXY_BINARY_PROVENANCE` /
`CHROXY_BINARY_SIGNATURE_GATE` (`binaryProvenance`).

`CHROXY_CONFIG_DIR` is a direct read too, and necessarily so — the merge layer
reads `config.json`, and this variable is what decides which `config.json` that
is. It is read **per filesystem call** rather than once at import, for the reason
given in [The config root](#the-config-root-chroxy_config_dir).

**The naive fallback.** Some schema keys have no explicit `envKeyForConfig` entry,
so their *merge-layer* lookup falls back to a bare `key.toUpperCase()` — which
drops the `CHROXY_` prefix and all word separators: `features` → `FEATURES`,
`billing` → `BILLING`, `workspaceRoots` → `WORKSPACEROOTS`, `userShell` →
`USERSHELL`, `trustMismatchMode` → `TRUSTMISMATCHMODE`, `summarize` →
`SUMMARIZE`, `binaryProvenance` → `BINARYPROVENANCE`, and so on. The tables mark
these *(unmapped)* wherever the key has no direct-read env var to list instead;
`summarize`, `features`, and `binaryProvenance` are unmapped at the merge layer
too, even though their rows list the direct reads above.

Those fallback names are **not a supported interface**:

- They are generic enough that an unrelated variable already in your environment
  could be picked up as chroxy config (this is exactly why `orchestration` was
  given an explicit `CHROXY_ORCHESTRATION` mapping in #6691).
- Object-typed keys would have to be supplied as a JSON string.

Set these keys in `~/.chroxy/config.json` instead. If you need an env override
for one of them, add an explicit mapping to `envKeyForConfig()` rather than
relying on the fallback.

### Nested config blocks at a glance

Several keys are object blocks whose sub-keys are validated at startup — a typo
inside one produces a non-fatal `unknown key` warning naming the supported set,
rather than being silently dropped.

| Block | Recognised sub-keys |
|-------|---------------------|
| `billing` | `creditTier`, `monthlyCreditBudgetUsd`, `budgetWarningPercent`, `egressCheck`, `datacenterPrefixes` |
| `worktreeGc` | `autoReap`, `reapIntervalMs`, `maxLockAgeMs` |
| `orphanReap` | `enabled`, `sweepIntervalMs`, `minAgeMs` |
| `sessionArchive` | `enabled`, `maxEntries`, `maxAgeDays`, `maxMegabytes` |
| `sessionCi` | `watch`, `wakeAgent`, `wakeOnBackgroundStop`, `intervalMs`, `discoveryIntervalMs`, `maxSurveysPerTick`, `maxConsecutiveWakes` |
| `userShell` | `enabled`, `requireApproval` |
| `environments.k8s` | `namespace`, `inCluster`, `kubeconfigPath`, `sidecarImage`, `imagePullPolicy`, `connectMode`, `namespaceQuota`, `namespaceLimitRange`, `workspace` |
| `environments.rancher` | `rancherUrl`, `clusterId`, `token`, `tokenEnv`, `tokenFile`, `caData`, `skipTLSVerify`, `defaultProjectId` |
| `notifications.discord` | `botName`, `billingAlerts`, `ciAlerts`, `colors`, `defaultColor`, `permissionColor`, `errorColor`, `updateThrottleMs`, `heartbeatIntervalMs`, `pruneAfterMs`, `staleAfterMs`, `offlineAfterMs`, `statePath`, `billingStatePath` |
| `providers` *(object form)* | `anthropicCompatible`, `openaiCompatible`, `acp`, `allowAnyModel` |

`summarize`, `features`, and `orchestration` have no unknown-key check today, so
a typo in one of those is silently ignored rather than warned about.

### Unrestricted provider models (`providers.allowAnyModel`)

The static-allowlist subprocess providers (currently `gemini` and `deepseek`)
hard-reject a model id that is not in their built-in list, even when the upstream
API already serves it — which otherwise forces a chroxy release just to add one.
`providers.allowAnyModel` is an array of provider ids that opt out of that check
(#6378):

```json
{
  "providers": {
    "allowAnyModel": ["gemini"]
  }
}
```

`codex` is no longer in that bucket (#7727): its allowlist is the installed
binary's own `model/list` answer, and it accepts any id while it has not been
able to ask. Listing `codex` here still works — the opt-out is checked ahead of
the catalog and is deliberately kept for a catalog that is wrong or unreachable
— but it is no longer needed to serve a model the OpenAI API already exposes,
and leaving it set makes a catalog that never arrived indistinguishable from one
that did.

That tri-state is worth naming, because "unrestricted" and "restricted to six
ids" are both wrong descriptions of codex today. **Catalog in hand** → its ids
are authoritative at both gates (`set_model` and session creation). **No catalog**
(cold daemon, an unresolved or failed probe, a binary below the `model/list`
floor) → unrestricted; any id is passed through to the binary. The two are
different facts and are never collapsed, so a probe that wedged does not silently
empty the picker. Where the catalog comes from, and what it does and does not
carry — notably **no context window** — is documented in
[Where the model list comes from](../../docs/providers.md#where-the-model-list-comes-from-modellist).

An opted-in provider passes the model id through verbatim and lets the upstream
API be the validator. Default is **off** for every provider, so the
misconfiguration-catching strictness is preserved unless you explicitly opt in.
A missing or non-array value is treated as an empty set; non-string entries are
dropped.

Note that this lives inside the **object** form of the `providers` key, which is
the same block that carries `anthropicCompatible` — it does not apply to the
legacy array form.

### Prompt evaluator skip heuristic

The prompt evaluator (see #3068) is gated by a fast local heuristic so trivial
follow-ups (`y`, `go`, `looks good`) don't pay the cost of an Anthropic
round-trip. A draft message **skips** evaluation when any of the following is
true:

- Length (after trim) is less than 20 characters
- The trimmed message matches the built-in continuation regex
  (case-insensitive): `^(y|n|yes|no|go|continue|run it|ok|okay|sure|sounds good|looks good|do it)\.?$`
- The trimmed message matches the per-session
  `promptEvaluatorSkipPattern` regex (also case-insensitive)

`promptEvaluatorSkipPattern` is a regex *source string* — for example
`"^please proceed"` or `"^(ship it|merge it|that's good)$"` — not a literal
phrase list. The pattern is OR-ed with the default; setting it cannot
**unblock** evaluation for messages already covered by the default rules. If
the source fails to compile (unbalanced brackets, etc.) the server logs a
warning and falls back to the default pattern only.

This config is consumed by the auto-evaluator hook (see `shouldSkipEvaluatorAsync`
in `packages/server/src/prompt-evaluator.js`); the on-demand "Evaluate"
button in the dashboard always evaluates, regardless of this setting.

### Per-provider skill allowlist

`providerSkillAllowlist` lets operators restrict which skills are eligible to
load for non-Claude providers (Codex, Gemini, etc.). Claude has its own
tool-gating layer; Codex and Gemini do not, so a malicious or buggy skill that
asks them to run a destructive shell command is harder to contain. The
allowlist scopes the per-session skill set to a known-good list per provider.

Shape: an object keyed by provider id (the same string used in the
`provider` config key); each value is an array of skill names (the file's
basename without the `.md` / `.markdown` extension).

```jsonc
{
  "providerSkillAllowlist": {
    "codex": ["coding-style", "git-workflow"],
    "gemini": ["coding-style"]
  }
}
```

Behaviour:

- **Allowlist omitted entirely** — legacy permissive: every loaded skill is
  eligible for every provider. Existing setups keep working without change.
- **Claude-family providers** (`claude-sdk`, `claude-cli`, `docker-sdk`,
  `docker-cli`, bare alias `claude`) — always permissive, even when the
  allowlist is configured. Claude's tool gating is the primary defense.
- **Non-Claude providers with an entry in the allowlist** — only skills
  whose basename appears in `allowlist[provider]` load. Other skills are
  silently filtered (a sanitised warn is logged for each drop).
- **Non-Claude providers with no entry, or an empty array** — fail-secure:
  ALL skills are filtered for that provider. An operator who configures
  the allowlist but forgets to add a key for `gemini` should NOT be
  silently permissive.

The filter runs after the global+repo merge and before the global byte
budget, so a deny-listed skill never counts against the budget.

### Skill content-hash trust

`trustMismatchMode` opts the server into a per-skill SHA-256 ledger so silent
post-review tampering is detected. On first activation the loader records each
skill's body hash to `~/.chroxy/skills-trust.json`; on every subsequent load
the recorded hash is compared against the current body.

Modes:

- **omitted (default)** — trust check disabled. No hashes are computed or
  written. Behaviour is identical to the pre-#3204 server.
- **`warn`** — mismatch logs a sanitised warning (basename + 8-char hash
  prefixes; same anti-leak pattern as the rejection warnings) and emits a
  `skill_changed` WS event so a paired dashboard can surface a prompt. The
  skill still loads — operator review is the gate.
- **`block`** — same warn + event, but the skill is filtered out of the active
  set so a tampered skill stops influencing prompts until the operator
  explicitly re-trusts it.

Hash scope: only the body AFTER frontmatter parsing is hashed, so cosmetic
frontmatter edits (renaming, switching activation mode, adjusting priority)
don't trigger a mismatch every time. Body edits, deletions, or replacements
do.

The trust file lives at `~/.chroxy/skills-trust.json` and is intentionally a
sidecar (not folded into `session-state.json`) so it can be inspected
directly. Format:

```jsonc
{
  "/Users/me/.chroxy/skills/coding-style.md": {
    "sha256": "abc123...",
    "firstSeen": "2026-05-03T12:34:56.000Z",
    "lastVerified": "2026-05-03T12:34:56.000Z"
  }
}
```

A corrupted or missing trust file is treated as empty (fail-open) so a single
bad write can't lock every skill out of every session.

### Binary provenance verification

`binaryProvenance` opts the daemon into pre-spawn provenance verification of the
external binaries it executes as providers (`claude`, `codex`, `gemini`) and of
`cloudflared`. This extends the always-on P1 integrity/quarantine check (#6708)
with two **opt-in, OFF-by-default** gates — see
[`docs/security/spawned-binary-provenance.md`](../../docs/security/spawned-binary-provenance.md).

```jsonc
{
  "binaryProvenance": {
    "mode": "off",           // "off" (default) | "warn" | "block"
    "signatureGate": false   // macOS spctl notarization gate
  }
}
```

- **`mode`** — a cross-platform SHA-256 **pin ledger** (`~/.chroxy/binary-trust.json`,
  same fail-open/atomic-0600 sidecar as the skill ledger). Each binary's hash is
  pinned on first sight (trust-on-first-use); a later change to that hash re-gates
  the binary. `warn` logs the change and still spawns; `block` **refuses the
  spawn** until the operator re-approves. Catches an in-place binary swap
  regardless of signature or quarantine state. `off` (default) skips the ledger
  entirely. Env override: `CHROXY_BINARY_PROVENANCE` = `off`/`warn`/`block`.
- **`signatureGate`** — when `true`, a binary that fails `spctl --assess`
  (Gatekeeper / notarization) is hard-blocked. For operators who run only
  notarized provider builds; chroxy's bundled providers are ad-hoc-signed and
  would be rejected, so it can only ever be opt-in. **macOS-only** — a documented
  no-op on Linux/Windows (the pin ledger still applies). Env override:
  `CHROXY_BINARY_SIGNATURE_GATE` = `1`/`0`.

Both fail-safe: when a gate is on, a failure blocks (`block` / signature) or is
loudly surfaced (`warn`) — an unverified binary is never silently spawned. A
`block`-mode failure surfaces as a `session_error`
(`code: PROVIDER_BINARY_PROVENANCE`) for providers, or aborts the tunnel start
(`code: TUNNEL_BINARY_PROVENANCE`) for `cloudflared`. To re-approve a
legitimately-updated binary, remove its entry from `~/.chroxy/binary-trust.json`
(or delete the file — it fails open and re-pins on next spawn).

### Skip permissions (TUI provider)

`dangerouslySkipPermissions` is a **TUI-only** opt-out from chroxy's permission
gate. When enabled, sessions on the `claude-tui` provider (the legacy CLI
session backend that drives the real `claude` TUI through a PTY) are spawned
with the `--dangerously-skip-permissions` flag and the chroxy permission hook
is elided entirely. Other providers (`claude-sdk`, `claude-cli`,
`docker-sdk`/`docker-cli`, `codex`, `gemini`) ignore the flag harmlessly —
they have their own permission paths and chroxy does not pass this through.

**What enabling it actually does:**

- Spawns the TUI `claude` binary with `--dangerously-skip-permissions`, so
  Claude itself stops prompting for tool approvals.
- Skips wiring chroxy's permission hook into the TUI session, so chroxy's own
  permission rule engine never sees a request to gate.
- Logs a loud `[security]` warning at startup identifying which config key
  surfaced the setting (see below).

**Sources, in precedence order** (highest priority first):

1. CLI flag: `chroxy start --dangerously-skip-permissions`
2. Config key: `dangerouslySkipPermissions` (canonical, mirrors the CLI flag name)
3. Config key: `skipPermissions` (legacy alias — see "Deprecation" below)
4. Default: `false`

Operators running headless deploys can pin the setting in `config.json`:

```jsonc
{
  "dangerouslySkipPermissions": true
}
```

At boot, when the resolved value is `true`, the server emits:

```
[security] dangerouslySkipPermissions=true (source: config.dangerouslySkipPermissions) — claude-tui sessions will spawn with --dangerously-skip-permissions and chroxy's permission gate is BYPASSED for those sessions
```

**Deprecation: the legacy `skipPermissions` key.**

Prior to #4246 the config-file key was `skipPermissions`. That spelling is
still honoured for one deprecation window so existing config files keep
working, but the server logs a warning at startup nudging operators to rename
the key:

```
[security] config key 'skipPermissions' is deprecated — rename it to 'dangerouslySkipPermissions' to match the CLI flag name. Both keys are honoured for now; the legacy key will be removed in a future release.
```

If both keys are present the canonical `dangerouslySkipPermissions` wins as
the value source, but the deprecation warning is still emitted to nudge
cleanup of the stale duplicate.

**Config-key vs wire-field distinction.**

This config key is the **server-wide default** applied to every new session
that does not specify the setting explicitly. It is distinct from the
per-session `skipPermissions` field on the WebSocket `create_session`
message (see `packages/protocol/src/schemas/client.ts`), which lets a single
session opt in at creation time — for example via the dashboard's TUI-only
checkbox. The per-session wire field is also `skipPermissions` (matching the
session-creation API surface) rather than `dangerouslySkipPermissions`; that
naming is intentional and does not carry the config-file deprecation.

When the per-session wire field is omitted, the session inherits the
server-wide default resolved from this config key. As with the config-file
flag, the wire field is honoured only by the `claude-tui` provider.

**Env var.** The matching environment variable is
`CHROXY_DANGEROUSLY_SKIP_PERMISSIONS` (canonical) with the deprecated alias
`CHROXY_SKIP_PERMISSIONS` honoured for the same deprecation window as the
config-file alias (#4384). Both follow the same precedence as their config-key
counterparts.

### Inactivity safety net

A session is protected by a two-stage timer pair (#3899, #3901): a soft
**warning** window followed by a hard **kill** window. Both fire only when
the server has heard nothing — no stream delta, no tool event, no result —
from the SDK / CLI for the configured duration.

| Stage | Key | Env var | Default | Behavior |
|-------|-----|---------|---------|----------|
| Soft | `resultTimeoutMs` | `CHROXY_RESULT_TIMEOUT_MS` | `1800000` (30 min) | Emits `inactivity_warning` event + push notification. Session stays alive. Clients render a "check in" chip in the activity indicator. |
| Hard | `hardTimeoutMs` | `CHROXY_HARD_TIMEOUT_MS` | `7200000` (2 h) | Emits `permission_expired` for every outstanding permission request, force-clears busy state, aborts any in-flight SDK query, and emits a generic `error` event (`"Response timed out after <duration> of inactivity"`). Session must be re-driven by the user. For claude-cli the child is retired (its in-flight tool work is terminated) and the next message resumes the conversation in a fresh child (#9287). |

**Whole milliseconds only (#7083).** Every millisecond option — `resultTimeoutMs`,
`hardTimeoutMs`, `streamStallTimeoutMs`, `backgroundShellHardQuiesceMs`,
`mcpToolCallTimeoutMs`, `terminalDownGraceMs`, and each entry of
`providerStreamStallTimeoutMs` — is truncated to an integer when the config is merged,
from the config file and the env var alike. A fractional value logs a warning naming the
key and the value it was changed to. They must be whole ms because they are sent on the
wire, where the protocol schemas require an integer. Note this is truncation toward zero,
so `30000.9` becomes `30000` — never rounded up into a range it did not qualify for. USD
options (`costBudget`, `billing.*`, provider `pricing.*`) are deliberately untouched.

Both fields share the same range (`30000`–`86400000`, 30 s – 24 h) and the
same WS schema cap (#3768). Values outside the range emit warn-only log
lines during validation; the runtime applies whatever was set. The
validator also warns if `hardTimeoutMs < resultTimeoutMs` — the soft
warning would never fire before the kill.

The legacy single-timer value was 5 min (#3749), which proved too aggressive
for legitimately slow tools (large fetches, long Bash commands, extended
thinking). The split lets operators keep the **warning** noisy (catch
genuinely stuck sessions early) while leaving the **kill** generous (don't
murder a 90-minute Bash build).

While a permission prompt is outstanding both timers are paused; on
resolution they re-arm with their respective windows (#2831, #3757). The
configured `resultTimeoutMs` is broadcast to clients on the `auth_ok`
message (#3760), letting the dashboard / app `ActivityIndicator` warn the
user when a turn is approaching the soft window. The matching
`inactivity_warning` event payload is `{ messageId, idleMs, prefab }`,
where `idleMs` is `resultTimeoutMs` and `prefab` is a suggested
check-in string (`"Status update?"`). Consumed by the dashboard
check-in chip in #3908 and the mobile chip in #3913. Both
`resultTimeoutMs` and `hardTimeoutMs` are broadcast as fields on
`auth_ok` so clients can render both the "approaching soft window"
warning and a "kill in Xh" countdown against the real configured
values rather than the BaseSession defaults (#3760, #3905).

### Provider selection

The `provider` key picks which AI CLI backs a session by default:

| Value | Backing binary / SDK | Required env |
|-------|----------------------|--------------|
| `claude-sdk` (default, #8266) | `@anthropic-ai/claude-agent-sdk` | Claude Code login or `ANTHROPIC_API_KEY` |
| `claude-tui` | drives the interactive `claude` TUI under a PTY (the default from #5819 until #8266) | Claude Code subscription login |
| `claude-cli` | `claude -p` (Claude Code CLI) | Claude Code login (CLI intentionally strips `ANTHROPIC_API_KEY` from its environment) |
| `claude-channel` *(research preview)* | `claude --channels` (Claude Code CLI, MCP channel transport) | Claude Code subscription login (rejects `ANTHROPIC_API_KEY`). Requires `claude` ≥ 2.1.80 |
| `gemini` | `gemini --prompt=<text>` CLI | `GEMINI_API_KEY` |
| `codex` | `codex exec` CLI | `OPENAI_API_KEY` |
| `docker-sdk` / `docker-cli` | Claude SDK/CLI inside a Docker container | Requires `environments.enabled=true` + Docker |

Clients can override the default per-session by passing `provider` in a `create_session` WebSocket message. See [../../docs/providers.md](../../docs/providers.md) for capability differences (plan mode, permission handling, resume, attachments) and troubleshooting.

### Agent connections

`agentConnections` assigns stable host-local names to explicit authentication
routes. A current client shows these entries under their runtime before creating
a session and sends the selected `connectionId`. The daemon persists the selected
descriptor with the session. Restore requires the same descriptor version, stable
connection id, runtime id, and requested authentication route; if any member of
that identity tuple changes or the connection is removed, restore is refused.

```json
{
  "agentConnections": [
    {
      "id": "codex-subscription",
      "label": "Codex subscription",
      "provider": "openai",
      "runtime": "codex",
      "authRoute": "native"
    },
    {
      "id": "codex-api",
      "label": "Codex API",
      "provider": "openai",
      "runtime": "codex",
      "authRoute": "api",
      "credentialKey": "OPENAI_API_KEY"
    },
    {
      "id": "local-ollama",
      "label": "Local Ollama",
      "provider": "local",
      "runtime": "ollama",
      "authRoute": "local",
      "inferenceLocation": "local"
    }
  ]
}
```

Supported built-in route/runtime pairs are `claude-tui` + `native`, `codex` +
`native` or `api`, `claude-byok` + `api`, and `ollama` + `local`. Other pairs,
including imported ACP authentication, appear as unsupported and cannot create a
session. Native credentials remain in the vendor CLI's own store. API entries
refer to the runtime's existing Chroxy credential-store slot or environment
variable by name (`OPENAI_API_KEY` for Codex and `ANTHROPIC_API_KEY` for Claude
BYOK); unsupported references cannot create a session. Literal `apiKey`,
`token`, `credential`, or `secret` fields are rejected.
Connection descriptors never contain credential values.

For Codex, a native selection removes OpenAI API environment settings from that
child process; an API selection supplies only the selected Chroxy credential.
Both explicit routes start Codex with per-process configuration that selects the
built-in `openai` provider and pins its API and ChatGPT service base URLs to the
vendor endpoints. Before `thread/start`, the daemon verifies the effective
provider with `config/read` and the requested credential class with
`account/read`; it then requires `thread/start` to report the built-in provider
before marking the connection ready. The daemon never switches between routes
automatically. Native login establishes the subscription billing route, while
account identity and entitlement eligibility remain `unknown` until Codex offers
an authoritative source.

For Claude, an explicit native selection removes API-key, bearer-token, custom
endpoint, and third-party cloud-provider route settings from the child process.
Session startup pins the generated settings to Anthropic's first-party endpoint
while retaining the normal Claude Code settings sources. It reruns the configured
binary health, quarantine, signature, and provenance checks immediately before both
`claude auth status --json` and the TUI spawn, using the exact binary, resolved
project directory, child environment, and generated settings file. The auth
probe must report `claude.ai` authentication through its first-party API provider
with no API-key source. A shell-free `SessionStart` hook then observes the
settings environment applied inside the real TUI process; a fresh session-private
nonce must confirm the exact Anthropic endpoint and the absence of API-key,
bearer-token, gateway, and third-party cloud selectors before Chroxy marks the
session ready. Missing, stale, custom, or unverifiable routes stop that TUI.
Every respawn repeats the full sequence. User and managed settings remain available;
project settings require direct folder approval or verified linked-copy trust.
The local settings source is never enabled. Instructions, skills, hooks and plugins
follow that scope decision;
if any effective setting changes the observed authentication or endpoint route,
the startup check fails closed. Chroxy runtime skills injected with
`--append-system-prompt` and Chroxy's permission hook/rules also continue to
apply. This proves the route at each startup, but it cannot prove that an
administrator will not refresh managed settings later in
the lifetime of an already-running vendor process. Discovery remains process-free
and reports readiness as unknown until startup. Legacy provider-only
`claude-tui` sessions keep their existing environment and settings behavior.
The native route is subscription billed; account identity and entitlement
eligibility remain `unknown` because the status command does not establish
either one.

### `claude-channel` (research preview)

`claude-channel` drives Claude through Anthropic's first-party **channels MCP
protocol** (`claude --channels`) instead of scraping the interactive TUI
(`claude-tui`) or calling the SDK / `claude -p` (`claude-sdk` / `claude-cli`).
A *channel* is a stdio MCP server that **pushes** events into a running
interactive `claude` session; chroxy bridges those events onto its normal
WebSocket/event pipeline. It bills the same way `claude-tui` does — against your
Claude subscription's **interactive allowance**, bypassing the programmatic
credit pool — because the events arrive in a real interactive session, not a
`claude -p` subprocess.

> **Status — scaffold only.** As of this writing the provider is a registered
> scaffold (#3953): it is listed by the registry and runs its `chroxy doctor`
> preflight, but `start()` throws "not yet implemented". The live bridge
> (spawn + IPC round-trip) lands in #3954. Selecting `claude-channel` today
> fails fast with a clear error rather than spawning anything.

**When to pick it over `claude-tui` / `claude-sdk`:**

- Over **`claude-tui`**: once the bridge lands, the channel transport replaces
  the fragile ANSI-scrape + PTY-keystroke approach with a documented MCP
  contract, and adds **live streaming** plus a **first-party permission relay**
  (Anthropic's `claude/channel/permission`, instead of the sidecar
  `permission-hook.sh`). Same subscription billing surface.
- Over **`claude-sdk` / `claude-cli`**: pick the channel path (like
  `claude-tui`) only when you want sessions to bill against your Claude.ai Pro /
  Max / Team **subscription** rather than the programmatic credit pool. The SDK
  remains the default and most-featured backend for programmatic billing.
- It is **not a strict superset of `claude-tui`**: the channel surface does
  **not** expose model switching or permission-mode switching (those stay the
  same gap `claude-tui` has), and resume / plan mode / thinking-level are not in
  the channel contract.

**Requirements and caveats:**

- **`claude` ≥ 2.1.80.** The `--channels` transport ships from this version
  (the locally-installed CLI used for the spike was v2.1.163). Permission relay
  additionally needs ≥ 2.1.81, but that surface lands with #3955; the scaffold
  preflight gates on the 2.1.80 channel-transport floor only. The dashboard
  picker should disable the option with an explanatory tooltip below 2.1.80
  (deferred — see [`docs/providers.md`](../../docs/providers.md#claude-channel-research-preview)).
- **`--dangerously-load-development-channels` is required during the preview.**
  Custom (non-allowlisted) channels are not on Anthropic's approved channels
  allowlist, so chroxy must pass this flag to load `chroxy-channel`. The flag
  bypasses **only** the channel allowlist, not org policy. A
  marketplace-approved `chroxy-channel` plugin removes the need for it — see
  [`packages/server/src/channels/PACKAGING.md`](src/channels/PACKAGING.md).
- **Protocol instability (preview).** Anthropic documents the channels contract
  as a research preview that "may change based on feedback". Treat each Claude
  Code minor bump as a smoke-test trigger for this provider; `claude-tui`
  remains the stable subscription-billed fallback.
- **Org / platform gating.** Channels are **not** available on Bedrock / Vertex
  / Foundry, and Team/Enterprise orgs must enable `channelsEnabled` in managed
  settings. `chroxy doctor` surfaces the binary + version preflight; org-policy
  failures surface at session start.

For the verified protocol contract, the capability matrix, and the go/no-go
rationale, see the spike:
[`docs/architecture/claude-channels-provider-spike.md`](../../docs/architecture/claude-channels-provider-spike.md).

### Kubernetes workspace PVC (`environments.k8s.workspace`)

When the K8s environment backend is active on a **multi-node** cluster, the
default `hostPath` workspace mount only works for Pods scheduled on the node
that owns the host directory — on every other node the Pod silently mounts an
empty `DirectoryOrCreate` and the workload sees no workspace. To make the
workspace cluster-wide, K8sBackend supports mounting a pre-provisioned
`PersistentVolumeClaim` instead (`#3385` / `#4547`).

The PVC strategy is **operator-side configuration**: the claim, mount path, and
read-only flag are cluster-ops concerns that don't vary per project, per
session, or per user. Set the block once in `~/.chroxy/config.json` and every
environment created on the K8s backend picks it up automatically (`#4556`).

```json
{
  "environments": {
    "enabled": true,
    "k8s": {
      "workspace": {
        "claimName": "chroxy-workspace-pvc",
        "mountPath": "/workspace",
        "readOnly": false
      }
    }
  }
}
```

| Field | Type | Required | Default | Notes |
|-------|------|----------|---------|-------|
| `claimName` | string | yes | — | Name of a pre-provisioned PVC in the target namespace. Must be a non-empty string. |
| `mountPath` | string | no | `/workspace` | Pod-side mount path. |
| `readOnly` | boolean | no | `false` | Mount the PVC read-only. |

The block shape is validated at config-load time — a typo (missing `claimName`,
wrong type) surfaces at startup, not at the first environment-creation call.
Docker and other non-K8s backends silently ignore the block, so it's safe to
leave in config when switching backends.

Per-create callers (a future dashboard or CLI flag) can pass an explicit
`workspacePVC` opt to override the configured default for a single environment;
the per-call value always wins. With no caller override and no config block,
the manager omits the field entirely and the K8s backend falls back to the
`hostPath` strategy (single-node clusters).

### Kubernetes resource quotas (CPU / memory requests & limits)

When the K8s environment backend is active, every Pod it creates carries CPU and
memory **requests** (what the scheduler reserves and the pod is guaranteed) and
**limits** (the hard ceiling enforced by the kernel/cgroup). This keeps a single
runaway session from starving the node (`#3195`).

If a `createEnvironment` call does not specify resources, the backend applies
these built-in defaults:

| Dimension | Request | Limit |
|-----------|---------|-------|
| CPU       | `500m`  | `2`   |
| Memory    | `512Mi` | `4Gi` |

All values are standard [Kubernetes resource quantities](https://kubernetes.io/docs/concepts/configuration/manage-resources-containers/):
CPU as a decimal number or milli-cpu (`500m`, `1`, `2`), memory as a binary-SI
quantity (`512Mi`, `2Gi`) or bytes. Docker-style memory suffixes (`512m`, `2g`)
are normalised to their binary-SI equivalents (`512Mi`, `2Gi`). Malformed
quantities are rejected before any Pod or Secret is created.

Per-create callers can override any field via the structured `resources` opt:

```js
await environmentManager.create({
  name: 'big-build',
  cwd: '/path/to/project',
  resources: {
    cpu: '1',          // requests.cpu
    memory: '1Gi',     // requests.memory
    cpuLimit: '4',     // limits.cpu
    memoryLimit: '8Gi' // limits.memory
  },
})
```

Unset fields fall back to the legacy flat `memoryLimit`/`cpuLimit` opts (applied
to both the request and the limit for that dimension) and then to the defaults
above. The structured `resources` opt always wins where both are present.

Docker and other non-K8s backends ignore the `resources` opt entirely.

Operators can also change the cluster-wide defaults when constructing the
backend: pass `defaultResources` as a partial `{ cpu, memory, cpuLimit,
memoryLimit }` object (merged over the built-ins) to raise/lower them, or
`defaultResources: null` to disable defaults so only explicit per-call values
produce a `resources` block.

### Kubernetes per-tenant namespace caps (`ResourceQuota` / `LimitRange`)

The pod-level `resources` block above limits each individual Pod. Now that the
K8s backend gives every tenant their own namespace (`#3194`), you can also set
**namespace-level** guardrails that apply to the tenant as a whole (`#5142`).
Both are **opt-in**; when unset the namespace-ensure path is unchanged. They are
only applied to per-tenant namespaces — never to the static default namespace.

**`environments.k8s.namespaceQuota`** ensures an idempotent `ResourceQuota` that
caps the AGGREGATE resources a tenant may consume across ALL their Pods:

```json
{
  "environments": {
    "backend": "k8s",
    "k8s": {
      "namespaceQuota": {
        "cpu": "8",          // aggregate requests.cpu cap
        "memory": "16Gi",    // aggregate requests.memory cap
        "cpuLimit": "16",    // aggregate limits.cpu cap
        "memoryLimit": "32Gi", // aggregate limits.memory cap
        "pods": 10           // max Pods in the namespace
      }
    }
  }
}
```

At least one field is required. `cpu`/`memory` map to the aggregate `requests.*`
keys, `cpuLimit`/`memoryLimit` to the aggregate `limits.*` keys, and `pods` to
the object-count quota. With a quota in place, Pods that lack their own
requests/limits will be REJECTED by the cluster — pair it with a `LimitRange`
(below) or the backend's own `defaultResources` so every Pod carries values.

**`environments.k8s.namespaceLimitRange`** ensures an idempotent `LimitRange`
that supplies cluster-level DEFAULT requests/limits, so Pods created without
explicit resources inherit namespace defaults (defence-in-depth on top of the
backend's own `defaultResources`):

```json
{
  "environments": {
    "k8s": {
      "namespaceLimitRange": {
        "cpu": "250m",       // defaultRequest.cpu
        "memory": "256Mi",   // defaultRequest.memory
        "cpuLimit": "1",     // default.cpu (the limit)
        "memoryLimit": "1Gi" // default.memory (the limit)
      }
    }
  }
}
```

At least one field is required. `cpu`/`memory` become the LimitRange
`defaultRequest`, while `cpuLimit`/`memoryLimit` become the `default` (limit).

Both blocks accept the same quantity grammar as the per-pod `resources` opt
(CPU as a decimal/milli-cpu string, memory as a binary-SI quantity; Docker-style
suffixes are normalised). Malformed quantities are rejected at startup. Each
configured object's ensure is idempotent (read-or-create, already-exists
swallowed) and cached per process, so it adds one read (plus a create if the
object is missing) per configured object the first time a tenant namespace is
used, and nothing on subsequent calls for that namespace.

### Semantic session titles (`features.semanticTitles`)

By default a session's sidebar label is a raw truncation of the first user
message. With `features.semanticTitles` on, that first turn also fires a cheap
one-shot model call that summarises the message into a short title (#6764).

```json
{
  "features": {
    "semanticTitles": true
  },
  "summarize": {
    "model": "haiku",
    "titleTimeoutMs": 15000
  }
}
```

**Enabling.** `features.semanticTitles: true` in config, or
`CHROXY_SEMANTIC_TITLES=1`. The env var also force-*disables* when set to `0`,
which is handy for tests and A/B runs without editing config. Like the other
`features` flags this is fail-closed — only a literal `true` (or the literal env
string `"1"`) turns it on.

**Which model.** Resolution order:

1. `CHROXY_SEMANTIC_TITLES_MODEL`
2. `summarize.model` — the same cheap-model override used by the sidebar
   "Summarize & start new session" action, deliberately reused so an operator who
   already tuned the summarizer gets the same model for titles
3. `haiku` (the built-in default)

The default stays a cheap Haiku alias so titling never burns a premium model.

**Timeout.** Resolution order:

1. `CHROXY_SEMANTIC_TITLES_TIMEOUT_MS`
2. `summarize.titleTimeoutMs`
3. `15000` (15 s)

Invalid or non-positive values in either source fall back to the default. The
timeout matters because the title call is fire-and-forget: without one, a stalled
provider connection leaves the promise pending forever, pinning the
`SessionManager` and the first message (an unbounded per-session leak) and never
tearing down the one-shot subprocess.

**Failure behaviour is always fail-open.** When the flag is off, the call fails,
the timeout fires, or no model access is available, the session silently keeps
the truncation-based label. A title is a cosmetic nicety — it never blocks or
fails a turn.

### Discord notifications (`notifications.discord`)

The Discord webhook sink (#5413 Phase 2) maintains one status-embed message
per project in a Discord channel, alongside (or instead of) Expo push. It is
**off by default** — it activates only when a webhook URL is present.

The webhook URL is a **secret** (anyone holding it can post to the channel)
and is therefore NOT a config key. Provide it via either:

- `CHROXY_DISCORD_WEBHOOK_URL` environment variable, or
- `~/.chroxy/credentials.json` (must be mode `0600`):
  `{ "discordWebhookUrl": "https://discord.com/api/webhooks/<id>/<token>" }`

The non-secret knobs live under `notifications.discord` in `config.json`:

```json
{
  "notifications": {
    "discord": {
      "botName": "Chroxy",
      "colors": { "chroxy": 1752220, "my-other-project": 10181046 },
      "defaultColor": 5793266,
      "permissionColor": 16753920,
      "errorColor": 15158332,
      "updateThrottleMs": 15000,
      "heartbeatIntervalMs": 300000,
      "pruneAfterMs": 86400000,
      "billingAlerts": true,
      "ciAlerts": true
    }
  }
}
```

| Field | Type | Description |
|-------|------|-------------|
| `botName` | string | Webhook display name + embed footer label (default `Chroxy`) |
| `colors` | object | Per-project embed sidebar colors, project name → decimal 24-bit RGB (`0`–`16777215`) |
| `defaultColor` | number | Sidebar color for projects without an override (default `5793266`, Discord blurple) |
| `permissionColor` | number | Sidebar color for the needs-approval state (default `16753920`, orange) |
| `errorColor` | number | Sidebar color for the session-error state (default `15158332`, red) |
| `updateThrottleMs` | number | Minimum interval between same-state routine embed updates per project (default `15000`; state changes always go out) |
| `heartbeatIntervalMs` | number | Elapsed-time footer refresh interval for live embeds — offline embeds are final and never re-PATCHed (default `300000`; `0` disables; minimum `10000`) |
| `pruneAfterMs` | number | Retention for state-store entries: entries untouched longer than this are dropped on load (default `86400000` / 24h; `0` disables; minimum `60000` / 60s — smaller values fall back to the default, since a retention shorter than the gap between events prunes the tracked message id in between and turns the embed into message-per-event spam; the last Discord message is kept). Heartbeat refreshes don't reset the clock — only real pipeline events do |
| `billingAlerts` | boolean | Kill-switch for the daemon-global billing-alert message (the 2026-06-15 billing canary). Default `true` when a webhook is configured; `false` keeps billing alerts off Discord while the per-project status embed stays on |
| `ciAlerts` | boolean | Kill-switch for CI-completion notices (#7428 — one fresh message per settled `ci_complete` event, no state tracked). Default `true` when a webhook is configured; `false` keeps them off Discord while the per-project status embed / billing alerts stay on |
| `staleAfterMs` | number | How long a live embed may go without a pipeline event before the sink marks the project **stale** (#5676 status watchdog; default `600000` / 10 min). Any finite value >= 0 is honoured; anything else falls back to the default |
| `offlineAfterMs` | number | How long a live embed may go without a pipeline event before the sink marks the project **offline** and stops re-PATCHing it (#5676; default `1800000` / 30 min). Same validation as `staleAfterMs` |
| `statePath` | string | Override for the status-embed state store (default `~/.chroxy/discord-webhook-state.json`). The caller defaults it and the config value wins — set it to relocate the store off `$HOME` |
| `billingStatePath` | string | Override for the billing-alert state store (default `~/.chroxy/discord-billing-state.json`), the billing-sink counterpart to `statePath` |

Status-message state (message ids, current state per project) persists in
`~/.chroxy/discord-webhook-state.json`; the billing-alert message tracks its own
id in `~/.chroxy/discord-billing-state.json`. Full setup walkthrough:
[docs/guides/discord-notifications.md](../../docs/guides/discord-notifications.md).

### Session signal relay (`notifications.sessionSignals`)

Off by default. Set `"notifications": { "sessionSignals": { "enabled": true } }`
in the daemon's `config.json` to enable it at startup. Merge this block into any
existing notification settings. The worker opens no listener and reads no
transcript.

- **Finished** comes from an explicit `[chroxy-status] done: …` declaration or
  the equivalent declared-status API write. Turn results and idle events are
  insufficient evidence of completion.
- **Blocked** comes from a declared blocked or stalled state, a failed restore,
  a failed provider start, or a nonrecoverable provider stop. The relay skips
  failures and replayed events from daemon startup. Queued blocked notices
  are retried while the incident is current and expire on recovery, provider
  restart, or daemon restart. A manual stop is ignored.
- **Needs Chris** comes from a pending declared decision, routed permission,
  or actionable question. Existing permission and question pushes continue to
  use the ordinary Chroxy path. The relay uses that same push manager for
  declared decisions and nested permissions.

Each direct local notice contains the state, timestamp, Chroxy session ID, a folder label
(the last path component), and a session label. To share specific display names,
list safe, intentional names in `shareSessionNames`. Other names use a stable
session label derived from its ID because automatic titles can contain user
input. Choose folder names and allowlisted labels that are safe to share.

The outbox is under `session-signals/outbox` in the Chroxy config root. It saves
each notice before delivery and retries a failed destination with
backoff. Delivered notices use stable filenames. Keep the files until their
outbox entry clears and keep the completed receipts for replay deduplication.
Direct delivery and intervention pushes continue while Gmail is waiting for a response.
Ordinary Chroxy push delivery follows your configured sinks and preferences.
Supplemental pushes use one recorded attempt per event because these sinks
cannot confirm or deduplicate an ambiguous send.

- **Indy pulls** JSON notices from `session-signals/codex-indy`. Use
  `indyMailboxDir` to place them in an absolute local directory, for example a
  dedicated `chroxy-signals` subfolder of an existing agent mailbox. Read that
  subfolder's files directly. The relay does not write the mailbox tool's shared
  index or wake a Codex thread.
- **Other agents pull** the same JSON notices directly from dedicated local
  directories in `agentMailboxDirs`. Supply an absolute directory for each
  agent. These directories must be distinct and separate from relay state.
- Local notices are bound to their destinations at enqueue time. Changing or
  removing a mailbox setting skips that destination for its queued notices.
  Older pending Indy deliveries without a recorded destination are skipped
  during upgrade.
- **Claude mail stub** writes a subject and JSON body to
  `session-signals/claude-mail` with the subject `[Chroxy Session Signal]`.
- **Mailbox note emails** opt in with `watchedMailboxDirs`, an array of up to
  eight absolute local directories. This setting is active only with
  `claudeDelivery: "gmail"` and a valid sender and recipient. Each folder is
  scanned at most every 30 seconds. The first successful scan records existing
  notes without sending mail, preventing a first-run flood. Each later scan queues
  at most ten new notes per folder, oldest modification time first, then filename;
  remaining notes wait for later scans without being marked seen. Later scans send
  each new note at most once, with receipts under `session-signals/mailbox-notes` that
  prevent repeats across restarts. Keep these receipts and baseline markers.
  A watched folder that overlaps relay state is disabled with a warning;
  other delivery continues. Missing or unreadable folders are retried later.
  Only regular files named `<sender>-<13-digit epoch ms>.json` qualify: the
  sender must start with an ASCII letter or digit and contain at most 64
  letters, digits or hyphens. Symlinks and other files are ignored.
  Note contents are never opened or read. Email contains only `eventType`
  (`mailbox-note`), `noteId` (filename without `.json`), sanitized `sender` and
  `folder` (watched directory basename), `time` (file modification time in ISO
  format), and `eventId`. Unsafe labels use `Sender withheld` or
  `Folder withheld`. Email delivery is at most once: a send interrupted mid-request
  with unconfirmed Gmail acceptance is not retried, to avoid duplicates. In rare
  cases a note therefore gets no email. An explicit retryable Gmail rejection
  keeps the job queued for a later drain.
  Subject: `[chroxy-relay] mailbox-note`. These events use
  Gmail only, with no push or local agent delivery.

For real Gmail delivery to Claude in Claude Duet on macOS, create a Google
account dedicated to the relay. While signed in to that account, create a
[Personal mode project and Desktop OAuth client](https://support.google.com/cloud/answer/15544987?hl=en#quick_setup_for_personal_use).
Enable the Gmail API in the same project and configure only
`https://www.googleapis.com/auth/gmail.send`. Choose the mailbox that Claude
checks as the recipient. If Claude checks the dedicated account's inbox, enter
that address in both fields explicitly.

Set the two addresses in the daemon's config while Gmail delivery is off.
The strings below are placeholders that must be replaced with the chosen addresses.

```json
{
  "notifications": {
    "sessionSignals": {
      "enabled": false,
      "gmailSender": "<dedicated Gmail address>",
      "gmailRecipient": "<Claude inbox address>"
    }
  }
}
```

Run `chroxy relay gmail authorize` in macOS Terminal. If the daemon uses an
alternate config file, add `--config <path>` after `gmail`. Use its same
`CHROXY_CONFIG_DIR` for delivery receipts. Enter the client ID and client secret
at the hidden prompts and select the dedicated account in the consent screen.
The command saves the send-only grant in macOS Keychain through a loopback
callback. Keychain is the sole credential source. Google documents the
[desktop consent flow](https://developers.google.com/identity/protocols/oauth2/native-app)
and [Gmail scopes](https://developers.google.com/workspace/gmail/api/auth/scopes).

Use `chroxy relay gmail test` with the same config to verify one accepted test
for the current grant and recipient. The test receipt prevents repeat sends for
that grant and recipient after acceptance or an uncertain result. After Gmail
accepts the test, set `enabled` to `true` and `claudeDelivery` to `"gmail"`.

- `claudeDelivery` defaults to `"stub"`. Only notices queued while Gmail is
  selected with valid addresses can become email. Changing either address
  prevents earlier queued email from going to the newly configured route.
- Gmail sends only Claude's copy. Indy and configured agent mailboxes receive
  local files, and the existing push routing stays active. Older config files
  can remove `claudeOnly`, which no longer controls delivery.
- `gmailSender` and `gmailRecipient` have no defaults. The grant must match the
  configured sender. A Gmail filter can match the fixed `[chroxy-relay]` prefix
  and apply the label that Claude checks.
  The body contains the event ID, time, event type, and sanitized labels up to
  80 characters. The project comes from the canonical project folder, with
  `Project` as the fallback when the daemon cannot identify one. The session
  label uses a deliberately named session or an allocated project name. A
  prompt-generated or unverified title uses the project and a short session ID.
  Rename a legacy session to record an intentional name. The old
  `shareProjectNames` setting is accepted for config compatibility.
- At most one Gmail send attempt can start per fixed ten-minute clock window.
  Eligible email goes out in priority order: needs Chris, blocked, then
  finished, then mailbox notes. A newer queued notice replaces the older email
  for the same session; separate mailbox notes are retained individually.
  Local mailbox delivery and push keep their own progress.
  Credentials unavailable before a send and explicit Gmail rejections stay
  retryable.
  An interrupted or ambiguous attempt retains a receipt under
  `session-signals/gmail/receipts` with its event ID. Check Gmail for that ID
  before taking any action. Gmail does not provide a send idempotency key.

### Ingested-event forwarding (`notifications.ingest`)

Events posted to `POST /api/events` by external sessions (Claude Code / Codex
hooks) always update the read-only external-session list in the Control Room.
By default they are also forwarded to the push and Discord sinks.
`notifications.ingest.forward` (boolean, default `true`) set to `false` keeps
every ingested event except `wave_complete` and `status` out of those sinks
while the external-session list stays live. Events the hooks tag as coming from
a `.claude/worktrees/` checkout (`data.worktree: true`, other than subagent
events) are always registry-only, regardless of this switch.

### Opt-in features (`features`)

Some surfaces are **off by default** and activate only when the operator opts in.
Each is gated by a strict-boolean config key under `features`, or by an env
override that must be exactly `1`:

```json
{
  "features": {
    "scheduler": false
  }
}
```

| Key | Env override | Default | What it enables |
|-----|--------------|---------|-----------------|
| `features.scheduler` | `CHROXY_ENABLE_SCHEDULER=1` | `false` | Headless execution of scheduled tasks (#6865) |
| `features.ide` | `CHROXY_ENABLE_IDE=1` | `false` | The IDE navigation surface (epic #6469) |
| `features.orchestration` | `CHROXY_ENABLE_ORCHESTRATION=1` | `false` | The orchestration/delegation harness (epic #6691) |
| `features.semanticTitles` | `CHROXY_SEMANTIC_TITLES=1` | `false` | Model-generated session titles (#6764) — see [Semantic session titles](#semantic-session-titles-featuressemantictitles) |

All four are **fail-closed**: anything other than a literal `true` in config (or
a literal `"1"` in the env) leaves the feature off, so `"yes"`, `1`, or `"true"`
in the config file do *not* enable it. `CHROXY_SEMANTIC_TITLES` is the one env
override that also force-*disables* when set to `0`.

#### `features.scheduler` — headless scheduled execution

Scheduled tasks (`~/.chroxy/scheduled-tasks.json`) can be created, listed, and
edited at any time, but they **never fire** unless this flag is on. With the flag
off the daemon arms no scheduler timers and starts no sessions — behaviour is
identical to a daemon without the feature.

When on, at each task's due time the daemon spins up (or resumes) that task's
session and runs its prompt with **no client connected**.

##### Supported providers — hook-routed providers are refused

> **A scheduled task only fires on a provider that answers permission prompts
> in-process.** Right now that is `claude-sdk` (the daemon default), `claude-byok`,
> `codex` (the app-server driver), `deepseek`, and `ollama`. Every other provider —
> `claude-tui`, `claude-cli`, `claude-channel`, and `gemini` — is **refused**: the task does not fire, no session is created, and the
> run is recorded with status `refused` naming the provider.

This is deliberate, not an oversight. The scheduler's whole safety story is that a
permission prompt raised by an unattended turn gets **denied** and the run fails
visibly. That requires observing the prompt and answering it programmatically,
which only providers with in-process permissions expose. Hook-routed providers
instead go out through `hooks/permission-hook.sh` → `POST /permission`, which the
daemon cannot answer with no client attached — such a run would stall on every
gated tool call until the 300-second auto-deny and then finish looking successful
with nothing actually done. Refusing is the honest outcome.

**A task with no explicit `target.provider` therefore does not fire**, because it
resolves to the daemon default. Set `target.provider` to one of the supported ids.
Widening support to hook-routed providers needs a programmatic
permission-answering surface for them — tracked in
[#7003](https://github.com/blamechris/chroxy/issues/7003).

##### The permission floor

Because nobody is watching the turn, a run that does fire runs under a hard floor:

- The run is pinned to the `approve` permission mode. A task whose stored
  `target.permissionMode` is `auto` or `acceptEdits` is **clamped down** to
  `approve` — a scheduled task can never grant itself auto-approval. (`plan` is
  allowed: it is stricter than `approve`.)
- **The clamp is re-asserted before every fire, not just at session creation.**
  A task's session is deliberately kept alive and reused across runs, and an
  operator inspecting it can change its permission mode by hand — so before each
  fire the daemon forces the clamped mode back on and verifies it by reading it
  back. If it cannot be verified, **the fire is skipped** and recorded `refused`.
  A manual switch to Auto therefore cannot leak into the next unattended run.
- The run is created with an explicit `skipPermissions: false`, so it does **not**
  inherit a server-wide [`dangerouslySkipPermissions`](#skip-permissions-tui-provider).
- The task's `target.cwd` is checked against the **same working-directory
  allowlist the dashboard enforces** — the credential-directory deny-list
  (`~/.ssh`, `~/.aws`, `~/.config`, `~/.chroxy`, …), your `workspaceRoots`
  allowlist if configured, and the `$HOME` fallback otherwise. `~/.chroxy/scheduled-tasks.json`
  is an editable file, so a hand-written `target.cwd` gets no more trust than one
  typed into the UI: a disallowed directory is recorded `refused` and does not fire.
- If the turn hits a permission prompt, there is no human to answer it: the prompt
  is **denied**, the turn is aborted, and the run is recorded as a failed run with
  the reason. A scheduled task that needs a permission fails visibly rather than
  escalating silently. A run that raised any prompt is **never** recorded
  `success`, even when the agent went on to finish its turn without the tool.
- To let a scheduled task actually perform a gated operation, author an explicit
  **permission rule** for it. Rules are matched before a prompt is raised, so an
  allow-rule is the one auditable, human-authored way to widen what a scheduled
  run may do — and the protected-path / secret-read floor still cannot be
  bypassed by one.

Each run records a last-run result plus its session id into the registry:

| status | meaning |
|--------|---------|
| `success` | the turn completed and no permission prompt was raised |
| `error` | the run happened and failed — including a run whose tool calls were denied |
| `timeout` | the run exceeded the per-run timeout and was abandoned |
| `skipped` | the slot passed unused (the daemon was down past the grace window) |
| `refused` | **nothing ran** — unsupported provider, disallowed cwd, or an unverifiable permission mode. A misconfiguration to fix, not a transient failure |

Runs are serialized (one at a time by default) so a burst of simultaneously-due
tasks cannot spawn a herd of sessions, a task is never re-fired while its previous
run is still in flight, and a task whose due time passed while the daemon was down
is skipped rather than fired late if it is more than an hour stale.

## Examples

### Using Config File Only

```bash
npx chroxy init  # Creates ~/.chroxy/config.json
npx chroxy start
```

### Overriding with Environment Variables

```bash
PORT=9000 CHROXY_MODEL=opus npx chroxy start
```

### Overriding with CLI Flags

```bash
npx chroxy start --model haiku --cwd ~/projects/myapp
```

### Combined Example

```bash
# Config file has: port=8765, model=sonnet
# Environment has: PORT=9000
# CLI flag has: --model haiku

npx chroxy start --model haiku

# Result: port=9000 (ENV), model=haiku (CLI)
```

## Validation

Chroxy validates the configuration at startup:

- **Unknown keys** in the config file trigger warnings (they are ignored)
- **Type mismatches** trigger warnings (e.g., port should be a number, not a string)
- Warnings are non-fatal - the server will still start

### Verbose Mode

Use `--verbose` to see exactly where each config value comes from:

```bash
npx chroxy start --verbose
```

Output example:
```
[config] Configuration sources:
  apiToken         = "abc12345..."       (config file)
  port             = 9000                (ENV)
  model            = "haiku"             (CLI)
  cwd              = "/Users/me/project" (default)
```

## `--no-auth` Trust Model

`--no-auth` is a **dev-only** mode. It is intended for running Chroxy against
loopback while iterating locally. When enabled:

- The server binds to `127.0.0.1` only — tunnel startup is skipped (any
  `--tunnel` flag is ignored, with an error logged if one was passed) and
  mDNS/Bonjour advertisement is disabled.
- Connecting clients are auto-authenticated immediately on WebSocket upgrade,
  without presenting an API token or going through the pairing flow.
- The token manager, pairing manager, and periodic token rotation are all
  disabled.

### Protocol-version assumption

Because `--no-auth` skips the auth handshake, the client never advertises its
protocol version. In that case the server pins the client's effective version
to its own `SERVER_PROTOCOL_VERSION` so that version-gated broadcasts (for
example the `server_status` tunnel-warming / ready events that require the
`TUNNEL_STATUS_MIN_PROTOCOL_VERSION` floor) reach dev clients instead of being
silently filtered out.

**The assumption is: a client connecting to a `--no-auth` dev server is built
from the same commit as the server and therefore speaks
`SERVER_PROTOCOL_VERSION`.** The server trusts itself and its local clients.
This is correct for the intended use — a freshly-built dashboard, app, or
`test-client.js` on the same developer machine.

**Known limitation:** if a stale-build client (shipped before a protocol
version bump) connects to a newer `--no-auth` dev server, it will receive
message shapes it cannot parse and may mis-render them. Rebuild the client
against the same commit as the server when you hit this. This is why
`--no-auth` is gated to loopback and why it must **not** be broadened to
remote fleets (CI runners, containerised test rigs reachable off-host, shared
dev hosts) without first reintroducing a protocol-version negotiation step
for un-authenticated clients.

### Operational guardrails

- `--no-auth` forces loopback-only binding and skips tunnel startup, so the
  server cannot be accidentally exposed to the public internet while auth is
  off. A warning is logged at startup, and an additional error is logged if
  a `--tunnel` flag was also passed.
- `chroxy dev` refuses to start with `noAuth: true` — the supervised dev
  workflow always requires a token.

## Best Practices

1. **Keep secrets in config file or environment variables** - Don't pass `--api-token` as a CLI flag (it would be visible in process lists)
2. **Use environment variables for deployment-specific values** - port, working directory, model selection
3. **Use CLI flags for one-off overrides** - testing different models, changing working directory temporarily
4. **Run `npx chroxy config`** to see your current config file contents
5. **Treat `--no-auth` as dev-only** - see the [`--no-auth` Trust Model](#--no-auth-trust-model) section above. Never pair `--no-auth` with a tunnel or a non-loopback bind.

## Troubleshooting

### Unknown key warnings

If you see warnings like:
```
⚠ Configuration warnings:
  - Unknown config key: 'maxConnections' (will be ignored)
```

This means your config file contains keys that Chroxy doesn't recognize. They will be ignored. Check for typos or remove unused keys.

### Type mismatch warnings

If you see warnings like:
```
⚠ Configuration warnings:
  - Invalid type for 'port': expected number, got string
```

Fix the type in your config file:
```json
{
  "port": 8765,  // number, not "8765" string
  "resume": true  // boolean, not "true" string
}
```

### Config not found

If you see:
```
❌ No config found. Run 'npx chroxy init' first.
```

Run `npx chroxy init` to create the config file, or specify a custom path:
```bash
npx chroxy start --config /path/to/config.json
```

## Daemon Git operations

Daemon Git operations allow HTTPS, SSH and Git transports. Partial clones can
fetch missing objects through those transports using trusted user transport
settings. Repository-local SSH commands, proxies and credential helpers are
reset for daemon operations. Local `file://` and filesystem-path remotes remain
disabled, including for promisor fetches; use an HTTPS or SSH remote for a
partial clone that the dashboard needs to inspect.

Isolated repository registrations persist after sessions end. List them with
`chroxy isolation list`. After reviewing a folder, run
`chroxy isolation release <path>` to release registrations at or beneath it.
Use `chroxy isolation release --only <path>` to release just that folder's
registration and keep its descendants registered. Both forms report how many
registrations were released.
Approving that folder through Chroxy's folder-trust review also releases those
registrations. The empty hooks directory and operation temporary files live in
private 0700 directories beneath the active configuration directory.

An isolated session cannot be opened in a folder that contains the active
configuration directory, including the configuration directory itself. Open the
session in the project folder instead. A saved session with such a folder is
shown as a failed restore and its folder is not registered.


## Folder approvals and linked worktree copies

Folder trust is stored separately from daemon configuration. A linked worktree
can load project settings when its administrative back-link proves its main
checkout and its compared configuration matches the owner's copy-set approval.
Existing direct approvals need one new review with `copyDigest` to include copies.
Repositories with command-bearing configuration, plugins, workflows, unknown
settings, or an incomplete comparison do not qualify. Direct approvals are unchanged.

Copy trust is unavailable on Windows and for web tasks pending cloud validation.
The status line uses user settings in a copy. Only `user` and, when trusted,
`project` are passed as setting sources; never `local`. See
[copy trust and its limits](../../docs/folder-trust-copies.md).
