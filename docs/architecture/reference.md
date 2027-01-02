# Chroxy Architecture Reference

Detailed component tables, protocol messages, and file reference for the Chroxy project.
For essential dev workflow, see [CLAUDE.md](/CLAUDE.md).

## Server Components

| Component | File | Purpose |
|-----------|------|---------|
| BaseSession | `src/base-session.js` | Shared session logic (model, permissions, lifecycle) |
| BaseTunnelAdapter | `src/tunnel/base.js` | Base class with shared recovery logic (backoff, events) |
| CheckpointManager | `src/checkpoint-manager.js` | Checkpoint creation/restore with git state |
| ChroxyChannelServer | `src/channels/chroxy-channel-server.js` | Stdio MCP channel server (`claude --channels` prototype, #3952) — research preview |
| CLI | `src/cli.js` | `init`, `start`, `config`, `tunnel setup` commands |
| ClaudeChannelSession | `src/claude-channel-session.js` | `claude --channels` MCP-transport provider (research preview, #3953 scaffold — `start()` throws until #3954 bridge) |
| CliSession | `src/cli-session.js` | Claude Code headless executor (stream-json) |
| CloudflareTunnelAdapter | `src/tunnel/cloudflare.js` | Cloudflare adapter (quick/named modes) |
| Config | `src/config.js` | Schema validation + merge (CLI > ENV > file > defaults) |
| ConnectionInfo | `src/connection-info.js` | Write/remove connection info file for programmatic access |
| ContainerLivenessMonitor | `src/container-liveness-monitor.js` | Proactive 30s poll (`DEFAULT_LIVENESS_INTERVAL_MS`) that detects a vanished container on an idle containerized session; Docker-agnostic via two injected seams — `enumerate()` (live targets) and `inspect(containerId)` → `running`/`gone`/`unknown` (#7601) |
| ContentBlocks | `src/content-blocks.js` | Content block builder for structured output |
| ConversationScanner | `src/conversation-scanner.js` | Conversation history file scanning (parallel) |
| CostBudgetManager | `src/cost-budget-manager.js` | Per-session cost budget tracking and enforcement |
| Crypto | `src/crypto.js` | X25519 key exchange + XSalsa20-Poly1305 encryption (tweetnacl secretbox) |
| DevPreview | `src/dev-preview.js` | Dev server preview tunnel management |
| DiffParser | `src/diff-parser.js` | Unified diff parser for git output |
| Doctor | `src/doctor.js` | Diagnostic command for troubleshooting |
| DockerSdkSession | `src/docker-sdk-session.js` | Containerized SDK executor (extends SdkSession) |
| DockerSession | `src/docker-session.js` | Containerized CLI executor (extends CliSession) |
| Duration | `src/duration.js` | Duration formatting utilities |
| EnvironmentHandlers | `src/handlers/environment-handlers.js` | WS message handlers for environment CRUD |
| EnvironmentManager | `src/environment-manager.js` | Persistent container environment lifecycle (create, destroy, snapshot, restore) |
| EventNormalizer | `src/event-normalizer.js` | Normalize SDK/CLI events into unified format |
| JsonlReader | `src/jsonl-reader.js` | JSONL file reading utilities |
| LanIp | `src/lan-ip.js` | Local network IP detection |
| Logger | `src/logger.js` | Shared logging utility |
| McpTools | `src/mcp-tools.js` | MCP (Model Context Protocol) server integration |
| MessageTransform | `src/message-transform.js` | Message transformation pipeline |
| Models | `src/models.js` | Model list management (static + dynamic from SDK) |
| PermissionHook | `src/permission-hook.js` | Permission hook management (CLI mode) |
| PermissionManager | `src/permission-manager.js` | Permission rule engine with per-session auto-allow/deny rules |
| Platform | `src/platform.js` | Cross-platform utilities (Windows/macOS/Linux) |
| ProviderRegistry | `src/providers.js` | Provider adapter interface + built-in registrations |
| PushManager | `src/push.js` | Push notifications via Expo Push API |
| SdkSession | `src/sdk-session.js` | Claude Agent SDK executor |
| ServerCLI | `src/server-cli.js` | CLI mode orchestrator |
| ServerCLIChild | `src/server-cli-child.js` | Supervised child entry point (IPC to supervisor) |
| Service | `src/service.js` | Service management utilities |
| SessionContext | `src/session-context.js` | Session context data extraction (git branch, project, diff) |
| SessionHandlers | `src/handlers/session-handlers.js` | WS message handlers for session lifecycle operations |
| SessionManager | `src/session-manager.js` | Session lifecycle management |
| WorktreeReclaimer | `src/worktree-reclaim.js` | Async lightweight list, single-id inspect receipts and reserved manual removal over `POST /api/worktrees/reclaim`; see [command and HTTP contract](../guides/worktree-reclaim.md) |
| SessionStatePersistence | `src/session-state-persistence.js` | Session state file I/O |
| StateFileWriter | `src/state-file-writer.js` | Session-state rotation and publication |
| StateOwner | `src/state-owner.js` | Dormant keeper client: acquisition, write acknowledgements and loss notification |
| StateKeeper | `src/state-keeper.js` | Standalone runtime probe and opt-in state-family lock/writer process |
| StateLockReceipt | `src/state-lock-receipt.js` | Waiting receipt writer and bounded reader, used by service status; startup does not write receipts yet |
| StateFolderSupport | `src/state-folder-support.js` | Local/network filesystem support classification |
| WindowsAcl | `src/windows-acl.js` | Built-ins-only owner ACL stamping, shared with platform utilities |
| SessionTimeoutManager | `src/session-timeout-manager.js` | Session idle timeout management |
| Supervisor | `src/supervisor.js` | Tunnel owner + child auto-restart (named tunnel mode) |
| TokenManager | `src/token-manager.js` | API token rotation + expiry management |
| ToolResult | `src/tool-result.js` | Tool result processing and formatting |
| TunnelCheck | `src/tunnel-check.js` | Tunnel health verification (DNS propagation) |
| TunnelEvents | `src/tunnel-events.js` | Tunnel event wiring helpers |
| TunnelRegistry | `src/tunnel/registry.js` | Tunnel adapter registry (`registerTunnel`/`getTunnel`/`parseTunnelArg`) |
| WebTaskManager | `src/web-task-manager.js` | Claude Code Web cloud task management |
| WsBroadcaster | `src/ws-broadcaster.js` | Message broadcast to session and global scopes |
| WsClientManager | `src/ws-client-manager.js` | Client connection lifecycle management |
| WsFileOps | `src/ws-file-ops/index.js` | File browsing/reading WS message handlers |
| WsForwarding | `src/ws-forwarding.js` | Session event → WS broadcast wiring |
| WsMessageHandlers | `src/ws-message-handlers.js` | WS message handler dispatch |
| WsPermissions | `src/ws-permissions.js` | Permission request/response WS message handlers |
| WsSchemas | `src/ws-schemas.js` | Zod schemas for WebSocket message validation |
| WsServer | `src/ws-server.js` | WebSocket protocol with auth + HTTP dashboard |

The state-owner/keeper toolkit is dormant in server startup (Refs #10318). Its
exclusive lock and writer cover only `session-state.json`, its `.bak` and their
temporary files. Configuration, credentials, archives, schedules and environment
files are outside that scope. The runtime probe remains independently runnable.
`chroxy doctor` classifies the data folder without taking its lock or creating it,
including when only its parent exists. Service commands can show a live waiting
receipt, but ordinary startup does not create one yet. Preview restarts preserve
the state files byte for byte and refuse if either file appears, disappears or
changes after validation. Config-directory migration skips lock files, waiting
receipts and temporary publication files; it does not acquire locks yet.
A 30 MB state used about 290 MB of keeper memory, held for the server's whole life.
Older servers ignore the lock; installing this toolkit alone does not prevent
two ordinary servers from using the same data folder.

## Docker Provider Env Var Allowlists

Both Docker providers forward only explicitly allowlisted env vars into the container — never the full host environment. The allowlists differ because the providers handle permissions differently.

| Env Var | `DockerSession` (CLI) | `DockerSdkSession` (SDK) | Purpose |
|---------|:---------------------:|:------------------------:|---------|
| `ANTHROPIC_API_KEY` | yes | yes | API authentication |
| `NODE_ENV` | — | yes | Node.js environment mode |
| `CLAUDE_HEADLESS` | yes | — | Enable headless stream-json mode |
| `CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING` | yes | — | Enable file checkpointing |
| `CHROXY_PORT` | yes | — | Permission hook HTTP port on host |
| `CHROXY_HOOK_SECRET` | yes | — | Permission hook auth secret |
| `CHROXY_PERMISSION_MODE` | yes | — | Permission handling mode |
| `CHROXY_PERMISSION_MODE_FILE` | **no** (host only) | — | Path to the live permission-mode sidecar. Deliberately NOT forwarded — see below |
| `CHROXY_HOST` | injected | — | Permission hook hostname (set to `host.docker.internal`) |
| `HOME` | forwarded from host | hardcoded in container | User home directory |
| `PATH` | forwarded from host | hardcoded in container | Executable search path |

**Why they differ:** `DockerSession` extends `CliSession`, which runs `claude -p` as a subprocess and uses an external HTTP permission hook to route permission requests back to the host server. This requires `CHROXY_PORT`, `CHROXY_HOOK_SECRET`, and `CHROXY_PERMISSION_MODE` inside the container, plus `CLAUDE_HEADLESS` for stream-json mode. `DockerSdkSession` extends `SdkSession`, which manages the conversation loop and permissions in-process via the Agent SDK — no external hook calls are needed, so those vars are omitted. `HOME` and `PATH` are forwarded from the host env in `DockerSession` but hardcoded by the SDK spawn callback in `DockerSdkSession` (`/home/<user>` and a standard POSIX path). `CHROXY_HOST` is not in the `FORWARDED_ENV_KEYS` array — it is dynamically injected by `DockerSession._spawnPersistentProcess()` when `CHROXY_PORT` is present, set to `host.docker.internal` so the container can reach the host's permission hook endpoint.

**Why `CHROXY_PERMISSION_MODE_FILE` stops at the host (#7337):** on the host, `CliSession` writes the session's current permission mode to a small sidecar file and names it in the child env, because `permission-hook.sh` prefers that file and re-reads it on *every* tool call — so a mid-session mode change reaches even the subprocess that is already running. `CHROXY_PERMISSION_MODE` alone is frozen at spawn and can only be refreshed by a kill-and-respawn, during which the still-live old child keeps resolving the stale mode. The sidecar path is a host tmp path, and `docker exec` cannot add a mount (mounts are fixed at `docker run`), so forwarding the key would name a path that does not exist inside the container. A containerized CLI session therefore still depends on the respawn to pick up a mode change; giving it the live channel needs a bind mount established in `_startContainer()`.

## App Screens

| Screen | Purpose |
|--------|---------|
| ConnectScreen | QR scan or manual URL/token entry |
| SessionScreen | Dual-view: chat mode + terminal mode |
| SettingsScreen | App version, server URL, tap-to-copy |
| OnboardingScreen | Initial onboarding flow for first-time setup |
| HistoryScreen | Conversation history browsing and resume |
| PermissionHistoryScreen | Permission request history viewer |

## App Components

| Component | File | Purpose |
|-----------|------|---------|
| ChatView | `src/components/ChatView.tsx` | Message list, tool bubbles, plan approval card (inline component) |
| TerminalView | `src/components/TerminalView.tsx` | xterm.js terminal emulator (WebView), resize forwarding, crash recovery |
| InputBar | `src/components/InputBar.tsx` | Text input with send/interrupt + mic button |
| SettingsBar | `src/components/SettingsBar.tsx` | Collapsible bar: model/permission/cost/agents |
| SessionPicker | `src/components/SessionPicker.tsx` | Horizontal session tab strip |
| MarkdownRenderer | `src/components/MarkdownRenderer.tsx` | Markdown parsing + inline code highlighting |
| CreateSessionModal | `src/components/CreateSessionModal.tsx` | New session creation dialog |
| DiffViewer | `src/components/DiffViewer.tsx` | Git diff modal with file list and line-level changes |
| FileBrowser | `src/components/FileBrowser.tsx` | Project file browser with syntax-highlighted viewer |
| FolderBrowser | `src/components/FolderBrowser.tsx` | Folder selection dialog for session cwd |
| ImageViewer | `src/components/ImageViewer.tsx` | Image preview modal |
| LockScreen | `src/components/LockScreen.tsx` | Biometric authentication lock screen |
| PermissionDetail | `src/components/PermissionDetail.tsx` | Permission request detail rendering |
| SessionNotificationBanner | `src/components/SessionNotificationBanner.tsx` | Session status notifications banner |
| DevPreviewBanner | `src/components/DevPreviewBanner.tsx` | Dev server preview tunnel banner |
| WebTasksPanel | `src/components/WebTasksPanel.tsx` | Cloud tasks panel/list |
| xterm-html | `src/components/xterm-html.ts` | Inline HTML template for xterm.js WebView |
| xterm-bundle | `src/components/xterm-bundle.generated.ts` | Generated xterm.js + FitAddon bundle |

## State Management (Zustand)

Key state: `connectionPhase` (ConnectionPhase enum), `wsUrl`, `apiToken`, `viewMode`, `messages[]`, `terminalBuffer`

`ConnectionPhase`: `disconnected` → `connecting` → `connected` / `reconnecting` / `server_restarting`
`selectShowSession`: stays on SessionScreen during transient disconnects (reconnecting/server_restarting)

Store files:
| File | Purpose |
|------|---------|
| `store/connection.ts` | Zustand state store (ConnectionPhase, actions) |
| `store/message-handler.ts` | WS message handling logic (auth flow, events) |
| `store/persistence.ts` | State persistence (saved connections, view mode) |
| `store/types.ts` | TypeScript type definitions |
| `store/utils.ts` | Store utility functions |

## Data Flow

```
[Mobile App / Desktop] ←WebSocket→ [Cloudflare] ←→ [WsServer]
                                                       ↕
                                              [Session Provider]
                                             /         |         \
                                   [CliSession]  [SdkSession]  [Docker*Session]
                                        ↕              ↕              ↕
                                   [claude -p]   [Agent SDK]   [docker exec → claude]
                                        ↕              ↕              ↕
                                            [Streaming JSON Events]
```

Session providers are selected via `--provider` flag or per-session at creation time.
Docker providers (`docker`, `docker-sdk`) require `--environments` flag. See [Container Isolation Guide](/docs/guides/container-isolation.md).

## WebSocket Protocol

### Client → Server

| Type | Purpose |
|------|---------|
| `add_mcp_server` | Add an MCP server, persisting it to the user's MCP config (BYOK lane; strict-primary gated — any non-primary token rejected) |
| `add_repo` | Add a repo to the server's configured repo list |
| `auth` | Authenticate with server token and device info |
| `browse_files` | Request file/directory listing within project |
| `close_dev_preview` | Close a dev server preview tunnel |
| `create_checkpoint` | Create a new checkpoint for session |
| `create_environment` | Create a persistent container environment (Docker Compose, DevContainer, or plain) |
| `create_session` | Create new session with optional name/cwd |
| `delete_checkpoint` | Delete a checkpoint by ID |
| `destroy_environment` | Remove a persistent container environment. Refuses while sessions are running inside it (`environment_error`, `code: ENVIRONMENT_HAS_LIVE_SESSIONS`) unless `force: true`, which destroys those sessions cleanly first — see [docs/decisions/2026-08-destroy-environment-live-sessions.md](../decisions/2026-08-destroy-environment-live-sessions.md) |
| `destroy_session` | Delete session by ID |
| `encrypted` | Encrypted message envelope (E2E encryption) |
| `get_agent_detail` | Request one custom agent's definition (description, tools, model, system prompt) by name and source |
| `get_diff` | Request git diff for uncommitted changes |
| `git_branches` | Request git branch list for session project |
| `git_commit` | Commit staged changes with a message |
| `git_stage` | Stage files for commit |
| `git_status` | Request git status for session project |
| `git_unstage` | Unstage files from commit |
| `input` | Send text or voice message to session |
| `interrupt` | Interrupt active Claude task |
| `key_exchange` | Send client X25519 public key for encryption |
| `launch_web_task` | Launch a Claude Code Web cloud task |
| `list_agents` | Request available custom agent definitions |
| `list_checkpoints` | Request list of checkpoints for session |
| `list_environments` | Request list of persistent container environments |
| `list_conversations` | Request scan of conversation history files |
| `list_directory` | Request home directory listing for browsing |
| `list_files` | Recursive file search within session CWD (case-insensitive substring match, max depth 3) |
| `list_repos` | Request list of configured repos |
| `list_sessions` | Request list of all sessions |
| `list_slash_commands` | Request available slash command definitions |
| `list_web_tasks` | Request list of cloud web tasks |
| `permission_response` | Respond to permission prompt (allow/deny); optional `scope: 'session'` beside `allow` labels "Allow for Session" (#8517) |
| `ping` | Client heartbeat for connection keep-alive |
| `read_file` | Request file content within project |
| `register_push_token` | Register push token for notifications |
| `remove_repo` | Remove a repo from the server's configured repo list |
| `rename_session` | Rename existing session by ID |
| `request_cost_summary` | Request per-session cost breakdown |
| `request_full_history` | Request complete JSONL history for session |
| `request_session_context` | Get context info for specific session |
| `restore_checkpoint` | Restore from a checkpoint (creates new session) |
| `resume_budget` | Resume a paused session after budget exceeded |
| `remove_mcp_server` | Permanently remove a configured MCP server from the user's MCP config (BYOK lane; strict-primary gated) |
| `trust_folder` | Trust the folder of a session so its project settings load, bound to reviewed `digest` and optional `copyDigest`; optional `target: main` is derived from the session worktree proof (primary token, not session-bound; `folder_trust_result`, then `folder_trust_state`) |
| `untrust_folder` | Stop trusting the folder of a session (same gate and reply); omitted scope or `scope: copy` removes direct approval and denies a proved worktree identity, `scope: main` revokes the proved main approval and lists surviving direct worktree approvals |
| `resume_conversation` | Resume a past conversation by creating a new session |
| `search_conversations` | Search conversation history by query |
| `set_model` | Change active Claude model |
| `set_permission_mode` | Change permission handling mode |
| `set_permission_rules` | Set session-scoped auto-allow/deny rules for eligible tools |
| `set_thinking_level` | Change thinking level: one of the levels the active model's roster row offers, else the Claude fallback `default`/`high`/`max` (claude-sdk: Claude Code's effort, #8700). `level: null` clears the session's override back to the provider/model default (#7786) |
| `subscribe_sessions` | Subscribe to updates for non-active sessions |
| `switch_session` | Switch to different active session |
| `teleport_web_task` | Pull cloud task result into local session |
| `unsubscribe_sessions` | Unsubscribe from non-active session updates |
| `user_question_response` | Respond to AskUserQuestion prompt |
| `write_file` | Write content to a file within the project |

### Server → Client

`evaluator_clarify` optionally carries the held input's `messageId` and admission
`attempt`. The server echoes that input before broadcasting the question. Clients
match the held input by identity when checking replayed answers, ignoring daemon
turns and unsent inputs. In that check, missing identity or an evicted anchor keeps the
question visible; an older server's later echo still clears it on other devices. The dashboard currently has no dismiss control; sending a new input clears it.

| Type | Purpose |
|------|---------|
| `agent_busy` | Agent started processing in session |
| `agent_completed` | Subagent completed execution |
| `agent_detail` | One custom agent's definition, reply to `get_agent_detail` |
| `agent_idle` | Agent finished processing in session |
| `agent_list` | Available custom agent definitions list |
| `agent_spawned` | New subagent spawned (transient event) |
| `auth_fail` | Authentication failed (timeout/invalid token) |
| `auth_ok` | Authentication successful with server info |
| `available_models` | List of models server accepts |
| `available_permission_modes` | List of permission modes for one provider (`provider` tags it; clients key rosters by provider) |
| `budget_exceeded` | Cost budget exceeded — session paused |
| `budget_resumed` | Previously paused session resumed after budget increase |
| `budget_warning` | Cost approaching budget limit |
| `claude_ready` | Claude Code ready for input |
| `checkpoint_created` | Checkpoint created (auto or manual) |
| `checkpoint_list` | List of checkpoints for session |
| `checkpoint_restored` | Checkpoint restored (new session created) |
| `client_joined` | New client connected to server |
| `client_left` | Client disconnected from server |
| `confirm_permission_mode` | Challenge auto mode (needs confirmation) |
| `conversation_id` | SDK conversation ID for session portability |
| `conversations_list` | List of conversation metadata (id, project, preview, mtime, size) |
| `cost_summary` | Per-session cost breakdown in response to `request_cost_summary` |
| `cost_update` | Cost update for session (sessionCost, totalCost, budget) |
| `dev_preview` | Dev server preview tunnel opened |
| `dev_preview_stopped` | Dev server preview tunnel closed |
| `diff_result` | Git diff for uncommitted changes |
| `directory_listing` | Home directory listing response |
| `encrypted` | Encrypted message envelope (E2E encryption) |
| `environment_created` | Persistent environment created successfully |
| `environment_destroyed` | Persistent environment removed |
| `environment_error` | Environment operation error |
| `environment_list` | List of persistent environments with status |
| `file_content` | File content with syntax metadata |
| `file_list` | Response to `list_files` — flat list of matching file paths |
| `file_listing` | Project file/directory listing response (from `browse_files`) |
| `git_branches_result` | Git branch list response |
| `git_commit_result` | Result of a `git_commit` operation (hash, message, or error) |
| `git_stage_result` | Result of a `git_stage` operation |
| `git_status_result` | Git status response (branch, staged, unstaged, untracked) |
| `git_unstage_result` | Result of a `git_unstage` operation |
| `history_replay_end` | End of session history replay. Carries `latestSeq` (the cursor to adopt) when complete; `incomplete: true` + optional `failedSeq` and no `latestSeq` when an entry could not be sent (#9021): the client leaves replaying but keeps its previous cursor |
| `history_replay_start` | Beginning of session history replay. A replay sent for a `subscribe_sessions` (background) session is bounded (#9924): the auth-time cursor delta on its first replay of the connection when that is small, otherwise `fullHistory: true` + `truncated: true` with only the newest entries (a full rebuild the client applies like any other). A tail's `historySeq` and `latestSeq` values are raised by 2^52, so the cursor a client keeps for a tailed session always gets a full replay, never a delta onto the tail; every later replay of that session on the same connection (and any replay for a cursor already in that range) is raised the same way, so its seqs sort in one band. A client that advertises `history_subscribe_full_replay_v1` (the agent-control client) is never sent a tail. `switch_session` always replays the whole retained history, and a session the socket already holds in full (the active one, or one sent by Sync Full History) is never sent a tail. All paced replays to one socket run one at a time (active session first, a session's replays in the order of their start frames); the replay of a session the client just opened preempts the running one at a chunk boundary, which resumes afterwards. Entries recorded while a replay runs are sent before its end frame. An entry whose frame alone could not be written under half the eviction limit is replayed reduced: same type, ids, seq and structure, long text cut |
| `key_exchange_ok` | Server X25519 public key for encryption |
| `mcp_servers` | Connected MCP servers list |
| `folder_trust_state` | Whether a session folder's project settings load: `trusted` or `untrusted`, with a summary, reviewed digests, optional copy origin/mismatch/main review, and when a change applies |
| `folder_trust_result` | Reply to `trust_folder` / `untrust_folder` |
| `message` | Parsed chat message (user/response/tool_use) |
| `model_changed` | Active model updated by user |
| `permission_expired` | Permission request expired or already handled |
| `permission_mode_changed` | Permission mode changed by user |
| `permission_outcome` | How a permission prompt ended (`allowed` / `denied` / `expired` / `stopped`), recorded in session history and sent only inside a history replay so a session switch or reload still shows it (#8348). Carries the same sanitized, capped tool `input` the live `permission_request` sent and, for `allowed`, which allow was chosen (`decision`: `allow` / `allowSession` / `allowAlways`) (#8503); both absent on entries saved before that |
| `permission_request` | Permission prompt from hook/SDK |
| `permission_resolved` | Permission resolved by another client — dismiss prompt |
| `permission_rules_updated` | Session permission whitelist updated — broadcast to all session clients |
| `plan_ready` | Plan complete, awaiting user approval |
| `plan_started` | Claude entered plan mode |
| `pong` | Heartbeat response to client ping |
| `primary_changed` | Last-writer-wins primary client changed |
| `repo_list` | Updated repo list in response to `list_repos`, `add_repo`, or `remove_repo` |
| `result` | Query stats (cost/duration/tokens) |
| `search_results` | Search results for a `search_conversations` query |
| `server_error` | Server-side error forwarded to app |
| `server_mode` | Which backend mode active (cli/terminal) |
| `server_shutdown` | Server shutting down (reason/ETA) |
| `server_status` | Non-error status update (e.g., recovery) |
| `session_activity` | Session busy state change (isBusy, lastCost) — global broadcast |
| `session_context` | Context info for specific session |
| `session_destroyed` | Session removed |
| `session_error` | Session operation error |
| `session_list` | All available sessions |
| `session_switched` | Switched to active session |
| `session_cost_threshold_crossed` | Soft warning when cumulative cost crosses a configured threshold (default $5); fires once per session |
| `session_timeout` | Session destroyed due to idle timeout |
| `session_updated` | Session metadata changed (e.g., rename) |
| `session_usage` | Per-session cumulative token + cost totals (inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens, costUsd, turnsBilled) after each priced `result` event. `costUsd` is not always a charge (#8624); see [session_usage cost derivation](#session_usage-cost-derivation) |
| `session_warning` | Session about to timeout (with remainingMs) |
| `slash_commands` | Available slash command definitions |
| `status` | Connection status (connected: true/false) |
| `stream_delta` | Token-by-token streaming response text |
| `stream_end` | Streaming response complete |
| `stream_start` | Beginning of streaming response |
| `subscriptions_updated` | Confirmation that session subscriptions were updated |
| `token_rotated` | API token was rotated (client must re-authenticate) |
| `tool_result` | Tool execution result output |
| `tool_start` | Tool invocation started |
| `user_question` | AskUserQuestion prompt from Claude |
| `web_feature_status` | Web features availability flags |
| `web_task_created` | Cloud task launched |
| `web_task_error` | Cloud task error |
| `web_task_list` | Response to list_web_tasks |
| `web_task_updated` | Cloud task status changed |
| `write_file_result` | Result of a `write_file` operation |

### Protocol Details

- `add_repo` takes `{ path, name? }` — `path` must be within the user's home directory; `name` defaults to the directory basename. `remove_repo` takes `{ path }`. On success both respond with `repo_list`; on failure they may respond with `session_error` (validation) or `server_error`.
- `list_files` takes `{ sessionId?, query? }` — performs a recursive walk of the session CWD (max depth 3) with optional case-insensitive substring filtering by `query`; responds with `file_list`.
- On success, `list_repos`/`add_repo`/`remove_repo` respond with: `{ type: 'repo_list', repos: [{ path, name, source: 'manual'|'auto', exists: boolean }] }`.
- `list_directory` requests a directory listing (optional `requestId`, echoed on the reply so a caller can claim only its own answer); `directory_listing` returns sorted non-hidden subdirectories (or error)
- `server_shutdown` sent before server goes down; `reason` is `'restart'` (coming back) or `'shutdown'` (not coming back); `restartEtaMs` is estimated ms until server is available (0 for permanent shutdown); supervisor standby health check also includes `restartEtaMs` for crash recovery
- `server_status` for non-error updates; `server_error` for error conditions
- `permission_request` includes an `input` field (always present, defaults to `{}`) with structured tool input for rich UI rendering; `remainingMs` (milliseconds until auto-deny) lets the client compute a local deadline without clock skew; `floored` (#7968) is the permission floor's verdict — `true` when the protected-path / secret-read floor forced this prompt to a person (see `docs/security/permission-floor.md`). Absent only from a daemon that predates #7968; read absence as unknown, never as `false`
- `list_conversations` triggers a scan of `~/.claude/projects/` JSONL files; `conversations_list` returns `{ conversations: [{ conversationId, project, projectName, modifiedAt, modifiedAtMs, sizeBytes, preview, cwd }] }` sorted by most recently modified
- `resume_conversation` accepts `{ conversationId, cwd?, name? }` where `conversationId` is a UUID and `name` (optional) labels the new session (defaults to `'Resumed'`); creates a new session with `resumeSessionId` and responds with `session_switched`
- `user_question` forwards `AskUserQuestion` prompts from plan mode; `user_question_response` sends the user's answer back
- `agent_spawned` fires when the subagent tool is detected — named `Agent` on current Claude Code builds, `Task` on older ones (#7395); both are recognised, and the provider's own `task_started` is the authoritative producer because it identifies subagents by `task_type` rather than by tool name. Description truncated to 200 chars.
- `agent_completed` fires per-agent on the provider's terminal signal (`task_notification`), at turn end, or on process crash/destroy. #7340: a subagent whose backgrounding the provider CONFIRMED (`task_started` with `is_backgrounded: true`, claude-cli only) is exempt from the turn-end sweep — it outlives its turn, and `task_notification` is then its only finalizer. Because agent events are transient and never replayed from history, the server re-emits `agent_spawned` for every still-running subagent after `history_replay_end`, so a reconnect or tab switch does not empty the client's badge list. #7396: claude-tui has no stream-JSON events, so it drives the same events from the PreToolUse/PostToolUse hooks (spawn; a foreground subagent ends at its own PostToolUse; `status: "async_launched"` confirms a background one) and from the `<task-notification>` for its tool-use-id in the session transcript, which is the finalizer; a background launch is confirmed only when the hook named a real tool-use-id and the transcript is readable. A confirmed agent is drained (`agent_completed`, with an in-process `reason`; the wire message still carries only the id) if the transcript is unreadable or no longer the resolved file for `AGENT_BLIND_TICKS_MAX` consecutive poll ticks, if the scanner skipped an over-cap unread tail after the launch, or after `AGENT_MAX_LIFETIME_MS` (12 h).
- `plan_started` fires on `EnterPlanMode` tool; `plan_ready` fires on `ExitPlanMode`, includes `allowedPrompts` payload — both are transient events (not recorded in history or replayed)
- `key_exchange` implements ECDH key exchange for end-to-end encryption; after `auth_ok`, client and server exchange public keys, derive a shared secret, and encrypt all subsequent messages; `auth_ok` includes `encryption: 'required'` when encryption is enabled or `encryption: 'disabled'` when turned off; disable with `--no-encrypt`
- `session_list` includes `provider` (provider name) and `capabilities` (feature flags from the provider adapter interface) per session. Also carries an optional `cumulativeUsage` snapshot per entry (#4091 / #4072) — same six-field shape as the `session_usage` event payload — so a reconnecting client sees the running cost without waiting for the next live event.
- Each `session_list` entry also carries `starting` (#8872): `true` while the provider's async `start()` has not settled, and clients do not offer such a session as openable. `session_start_settled` refreshes the list when it settles. That refresh and the one after `session_restore_failed` are coalesced to one `session_list` per event-loop turn (#8873): start outcomes that land in the same turn, such as restores failing together at boot, share one list; outcomes in later turns each get their own. The wait is bounded (#8876): after `PROVIDER_START_DEADLINE_MS` (60 s, in `session-manager.js`) an unsettled start fails with `START_TIMEOUT` through the ordinary failure path (`session_create_failed` for a fresh session, `session_restore_failed` and a re-park for a restore). A provider class can override the deadline with `static get startDeadlineMs()` (a positive number, or `null` for none); `DockerByokSession` opts out because its image build and `postCreateCommand` are separately bounded.
- `auth` accepts optional `deviceInfo: { deviceId, deviceName, deviceType, platform }` for multi-client awareness
- `auth_ok` includes `clientId` (assigned ID) and `connectedClients` (list of all connected clients)
- `client_joined` broadcasts when a new client authenticates; `client_left` on disconnect
- `primary_changed` broadcasts last-writer-wins primary status per session (fires on `input`)
- `set_permission_mode` accepts optional `confirmed: true` (required for `auto` mode); without it, server responds with `confirm_permission_mode` challenge containing a `warning` string
- `set_permission_rules` accepts `{ rules: [{ tool, decision }], sessionId? }` where `tool` must be one of the eligible tools (`Read`, `Write`, `Edit`, `NotebookEdit`, `Glob`, `Grep`) and `decision` is `'allow'` or `'deny'`; tools in `NEVER_AUTO_ALLOW` (`Bash`, `Task`, `WebFetch`, `WebSearch`) are rejected; sending an empty array clears all rules; server broadcasts `permission_rules_updated` with the current rules to all session clients
- `cost_update` sent after each query with `{ sessionCost, totalCost, budget }` where budget is null if no cost budget configured
- `session_usage` (#4072) sent after each priced `result` event with `{ sessionId, cumulativeUsage: { inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens, costUsd, turnsBilled } }`; drives the dashboard sidebar cost badge (#4073) and mobile session-header badge (#4074); subscription-billed providers (cost: null) do not emit
- `session_cost_threshold_crossed` (#4075) fires ONCE per session when cumulativeUsage.costUsd >= the configured `costThresholdUsd` (default $5; set to 0 to disable); payload `{ sessionId, costUsd, thresholdUsd }`; dashboard renders a dismissible toast and mobile renders a CostThresholdBanner
- `budget_warning` sent when session cost exceeds 80% of budget; `budget_exceeded` when budget is hit (session paused); `resume_budget` from client to unpause; `budget_resumed` broadcast by server after successful resume
- `session_updated` payload: `{ type: 'session_updated', sessionId, name }` — broadcast globally when a session is renamed (user-initiated or auto-label)
- `session_warning` sent before session timeout with `{ sessionId, name, reason, message, remainingMs }`; `session_timeout` when session is destroyed
- `token_rotated` broadcast when API token is rotated by TokenManager; includes `{ expiresAt }` only — the new token is NOT sent over the wire for security; clients must re-authenticate
- `checkpoint_created` payload: `{ sessionId, checkpoint: { id, name, description, messageCount, createdAt, hasGitSnapshot } }`; `checkpoint_list` returns array of checkpoints; `restore_checkpoint` creates a new session from checkpoint state
- `launch_web_task` includes a `prompt` string field; `web_task_created` confirms task launch; `web_task_updated` streams status changes; `teleport_web_task` pulls completed task result into local session
- `dev_preview` sent when a dev server tunnel is opened with `{ url, port }` (session-scoped via `broadcastToSession`); `close_dev_preview` from client to shut it down
- **Broadcast scoping (#1138):** `_broadcastToSession(sessionId, message)` defaults to `client.activeSessionId === sessionId || client.subscribedSessionIds.has(sessionId)`, delivering to clients viewing or subscribed to that session. Session-scoped messages: `stream_delta`, `model_changed`, `permission_mode_changed`, `budget_resumed`, `primary_changed`, `session_context`, `dev_preview`, `dev_preview_stopped`, and normalizer event messages. Global messages use `broadcast()`: `session_list`, `session_destroyed`, `session_activity`, `session_updated`, `client_joined`, `client_left`, `token_rotated`, `available_models`, `session_warning`, `session_timeout`, `server_error`, `server_status`, `server_shutdown`, `web_task_created`, `web_task_updated`, `web_task_error`.
- `mcp_servers` lists connected MCP tool servers and their status
- `auth_ok` includes `protocolVersion` (integer, currently `2`) — bumped on breaking wire-shape changes; the app stores this and logs unknown message types when the server version is newer, enabling graceful degradation when the app lags behind the server. v2 (#2849) introduced the structured `server_status { phase: 'tunnel_warming' | 'ready' }` form, gated to clients that advertised ≥ v2.
- `permission_resolved` broadcast to all clients when another client approves or denies a `permission_request`; payload: `{ requestId, decision, reason?, scope?, sessionId }`; receiving clients should dismiss the corresponding prompt. `scope: 'session'` (#8517) rides beside `decision: 'allow'` when the answer was "Allow for Session": a label only (the session rule is the answering client's separate `set_permission_rules`), absent on any other resolution, and from a daemon older than the field -- a client then keeps the `allowSession` it set locally rather than overwriting it with the plain `allow`. `reason: 'stopped'` (#8374) marks a prompt the user cancelled with Stop -- it arrives with `decision: 'deny'`, and clients show it as stopped rather than Denied. `reason: 'aborted'` is any other abort of the turn (a stalled stream, a dead provider process): clients treat it as the ordinary deny it carries and the durable outcome is `expired`. The question variant (#8470) is `{ toolUseId, decision: 'deny', reason: 'superseded', sessionId }` with no `requestId`: the agent asked a second AskUserQuestion while the first was open, the first was ended as a deny, and clients show its card as replaced, not answered. The answered question variant (#9582) is `{ toolUseId, decision: 'answered', reason: 'answered', resolvedBy: { kind: 'user' }, answer, answers?, sessionId }`: once a `user_question_response` is delivered, the server sends it to every viewer of the question's session, so a client that did not answer marks its card answered with the answer that landed (the typed text for an "Other" answer; `answers` is the multi-question map) and disables its buttons. Clients mark such a card confirmed, and a later `QUESTION_NOT_DELIVERED` for a losing concurrent answer does not retract it. Only a delivered answer is announced; a stale, refused or duplicate one is not (no other question resolution emits a frame). A question answer the server drops (stale, superseded or timed-out question) gets the answering client only an `error { code: 'QUESTION_NOT_DELIVERED', toolUseId, sessionId, fatal: false }`; the card it marked answered on send is retracted to "not delivered". The frame is sent only to a client entitled to the question's session, and only for a route removed within the last 15 minutes (`QuestionRouteMap` remembers the owner and a digest of the answer that landed, at most 64 records per session and 512 overall, evicting from the session holding the most, so one session's activity cannot decide another's notice; nothing about an unentitled or unknown id is logged either, since logs are fanned out as `log_entry`); an unknown id, or an id of another session, gets nothing, and a duplicate of the answer that landed gets nothing either. A superseded question is also recorded on its `user_question` history entry, so a replay delivers it with `superseded: true` and clients show it as replaced rather than "(resolved)". Only to a client advertising `history_question_superseded_v1`: an older build would show the replayed question as a live, answerable card until replay end and then as "(resolved)", so it is not sent the question at all
- `subscribe_sessions` / `unsubscribe_sessions`: clients send these to receive session-scoped messages for non-active sessions (background monitoring); `subscriptions_updated` confirms the current set of subscribed session IDs
- `session_activity` global broadcast on stream start/end: `{ sessionId, isBusy: true/false, lastCost }` — allows clients to show busy state for any session
- `search_conversations` accepts `{ query }` and responds with `search_results`: `{ query, results: [{ conversationId, project, projectName, preview, cwd, snippet, matchCount }] }`
- `request_cost_summary` responds with `cost_summary`: `{ totalCost, budget, sessions: [{ sessionId, name, cost, model }] }`
- `write_file` accepts `{ sessionId, path, content }` and responds with `write_file_result`: `{ path, error }` (`error: null` on success, `error: string` on failure)
- `git_status` / `git_branches` / `git_stage` / `git_unstage` / `git_commit` are project-scoped git operations; results dispatched via `_gitStatusCallback`, `_gitBranchesCallback`, `_gitStageCallback` (handles both `git_stage_result` and `git_unstage_result`), and `_gitCommitCallback` in the app store

## Project Files

### session_usage cost derivation

`cumulativeUsage.costUsd` (#8624) is not always a charge. Where it comes from, per provider:

| Providers | Source of `costUsd` |
|-----------|---------------------|
| claude-sdk, claude-cli, docker-sdk, docker-cli, docker | SessionManager counts the increase in the conversation's running `total_cost_usd` on each turn. Claude Code uses built-in token prices, so a subscription login shows an API-rate equivalent. |
| claude-byok, docker-byok, deepseek, ollama, gemini-byok, config-driven anthropic-compatible endpoints | Chroxy's own estimate: `computePromptCostUsd` over the price table (`byok-session.js`). |
| codex, gemini, ACP, claude-tui, claude-channel | `cost: null`, so no badge. |

The session's `billingClass` (on `session_list`) says whether the figure is a charge: `api-key` and `programmatic-credit` are charges, `subscription` is not. Both badges use `describeCostFigure` / `formatSessionCostBadge` (`@chroxy/store-core`): a subscription figure renders as `≈$x` labelled "API-rate equivalent", and the tooltip / breakdown sheet names the source and billing class. A missing `billingClass` stays neutral.

SessionManager saves the last priced total and its provider conversation ID.
A fresh conversation or a genuine decrease starts a new segment. A decrease
within floating-point rounding tolerance leaves the higher baseline intact.
Each SDK query keeps its own conversation ID. Once a newer query starts, an
older query's result counts its tokens and billed turn once and contributes
zero cost. It cannot change the baseline, resume locator or monthly meter.
An overlap can therefore undercount spend. The server logs one warning per
superseded result and persists `cumulativeUsage.costApproximate: true` for
the rest of the session, including `session_usage` updates and session lists.

**Monthly credit accounting.** For each SDK conversation ID, the server
saves the first known credential source label and billing class alongside
the cost baseline. Each query reports its own identity at init and on receipt
of a result, even if the query was superseded. The server also checks the
billing class used when posting the increase. A result without an init or
credential label supplies no evidence of a switch. The server keeps the
known source for that conversation when classifying the charge. A query
that never initializes or reports a result has no effect on billing.

If a source or class changes, the server marks that conversation
`monthlyAmbiguous` and sets the session's `cumulativeUsage.costApproximate`.
The monthly meter skips the increase that revealed the switch and every
later increase for that conversation. This can undercount monthly credit
spend. Prior charges remain in place. Session cost, budget, token counts and
billed turns follow the same rules as before.

The decision survives restarts, returning to the original credential and
decreases in the running total. A fresh conversation ID starts clean.
Returning to a previously seen ID restores its own decision. When SessionManager
receives an error with code `resume_unknown`, it clears the baseline and
the rejected ID's billing record. CliSession emits this event. SdkSession
does not. The lifetime approximation flag remains set even when a fresh
conversation bills normally.

**Dashboard Take over** (`resume_conversation`) creates a new Chroxy session.
Before the provider starts, the server looks up the conversation ID in the
archive and retained session records. It carries over only a matching price
baseline and billing decision, including any monthly exclusion. Usage and
session budget spend start at zero. With a saved total of $5, the next $6
total adds $1 to the new session and, for stable credit billing, $1 to the
monthly meter. An ambiguous conversation adds nothing to the monthly meter
and stays marked approximate. Without a matching price the first total
counts in full.

Native archive restore keeps the session balance without adding past spend to
the monthly meter again. It recomputes warning, exceeded and paused state from
the balance and current limit. With no limit all three clear. An explicit
budget resume does not survive archive restore, even under an unchanged limit.
Ordinary daemon restarts retain their existing budget state.

**Upgrading older snapshots (#9827).** Existing lifetime totals stay as recorded,
including any past overcount. When a snapshot predates the saved baseline, the
last retained priced result after the most recent resume rejection supplies it.
A rejection invalidates all earlier prices even when a replacement locator
is already saved. Without a usable result, lifetime spend cannot tell us the
last provider total. The first priced result after restore counts in full and
may repeat earlier spend if history evicted the last price. Later
turns count only the increase. New snapshots store the baseline separately, so
evicting history no longer loses it.

### Server (`packages/server/src/`)

| File | Purpose |
|------|---------|
| `base-session.js` | Shared session logic (model, permissions, lifecycle) |
| `channels/chroxy-channel-server.js` | Stdio MCP channel server (`claude --channels` prototype, #3952) — research preview |
| `checkpoint-manager.js` | Checkpoint creation/restore with git state |
| `claude-channel-session.js` | `claude --channels` MCP-transport provider (research-preview scaffold, #3953) |
| `cli.js` | CLI commands (init, start, config, tunnel setup) |
| `cli-session.js` | Claude Code headless executor (stream-json) |
| `config.js` | Config schema validation + merge precedence |
| `connection-info.js` | Write/remove connection info file |
| `container-liveness-monitor.js` | Proactive 30s container-liveness poll; injected `enumerate` / `inspect` seams (#7601) |
| `content-blocks.js` | Content block builder for structured output |
| `conversation-scanner.js` | Conversation history file scanning (parallel) |
| `cost-budget-manager.js` | Per-session cost budget tracking |
| `crypto.js` | X25519 key exchange + XSalsa20-Poly1305 encryption (tweetnacl secretbox) |
| `dev-preview.js` | Dev server preview tunnel management |
| `diff-parser.js` | Unified diff parser for git output |
| `docker-sdk-session.js` | Containerized SDK executor (extends SdkSession) |
| `docker-session.js` | Containerized CLI executor (extends CliSession) |
| `doctor.js` | Diagnostic command for troubleshooting |
| `duration.js` | Duration formatting utilities |
| `handlers/environment-handlers.js` | WS message handlers for environment operations |
| `environment-manager.js` | Persistent container environment lifecycle management |
| `event-normalizer.js` | Normalize SDK/CLI events into unified format |
| `jsonl-reader.js` | JSONL file reading utilities |
| `lan-ip.js` | Local network IP detection |
| `logger.js` | Shared logging utility |
| `mcp-tools.js` | MCP (Model Context Protocol) server integration |
| `message-transform.js` | Message transformation pipeline |
| `models.js` | Model list management (static + dynamic from SDK) |
| `permission-hook.js` | Permission hook management (CLI mode) |
| `permission-manager.js` | Permission rule engine (per-session auto-allow/deny) |
| `platform.js` | Cross-platform utilities (Windows/macOS/Linux) |
| `providers.js` | Provider adapter registry + built-in registrations |
| `push.js` | Push notifications via Expo Push API |
| `sdk-session.js` | Claude Agent SDK executor |
| `server-cli.js` | CLI mode orchestrator |
| `server-cli-child.js` | Supervised child entry point (IPC to supervisor) |
| `service.js` | Service management utilities |
| `session-context.js` | Session context data extraction (git, project) |
| `handlers/session-handlers.js` | WS message handlers for session lifecycle |
| `session-manager.js` | Session lifecycle management |
| `session-state-persistence.js` | Session state file I/O |
| `state-file-writer.js` | Session-state rotation and publication |
| `state-owner.js` | Dormant keeper client and IPC write acknowledgements |
| `state-keeper.js` | Runtime probe and opt-in state-family lock/writer |
| `state-lock-receipt.js` | Waiting receipt lifecycle and bounded service-status reader; not called by startup yet |
| `state-folder-support.js` | Filesystem support classification |
| `windows-acl.js` | Shared owner ACL implementation and SID cache |
| `session-timeout-manager.js` | Session idle timeout management |
| `supervisor.js` | Supervisor: tunnel owner + child auto-restart |
| `token-manager.js` | API token rotation + expiry management |
| `tool-result.js` | Tool result processing and formatting |
| `tunnel-check.js` | Tunnel health verification (DNS propagation) |
| `tunnel-events.js` | Tunnel event wiring helpers |
| `tunnel/base.js` | BaseTunnelAdapter — shared recovery logic |
| `tunnel/cloudflare.js` | CloudflareTunnelAdapter — quick/named modes |
| `tunnel/index.js` | Tunnel module entry — re-exports + registers built-in adapters |
| `tunnel/registry.js` | Tunnel adapter registry + `parseTunnelArg` flag parser |
| `web-task-manager.js` | Claude Code Web cloud task management |
| `ws-broadcaster.js` | Message broadcast to session and global scopes |
| `ws-client-manager.js` | Client connection lifecycle management |
| `ws-client-sender.js` | Message send/encrypt logic per client |
| `ws-file-ops/index.js` | File browsing/reading WS message handlers (entry point) |
| `ws-file-ops/browser.js` | File/directory browsing handlers |
| `ws-file-ops/reader.js` | File content reading handlers |
| `ws-file-ops/git.js` | Git operation handlers (status, diff, stage, commit) |
| `ws-file-ops/common.js` | Shared utilities for file operations |
| `ws-forwarding.js` | Session event → WS broadcast wiring |
| `ws-message-handlers.js` | WS message handler dispatch |
| `ws-permissions.js` | Permission request/response WS handlers |
| `ws-schemas.js` | Zod schemas for WebSocket message validation |
| `ws-server.js` | WebSocket protocol with auth + HTTP dashboard |

### App (`packages/app/src/`)

| File | Purpose |
|------|---------|
| `App.tsx` | App root with navigation |
| `screens/ConnectScreen.tsx` | QR scan + manual connection UI |
| `screens/SessionScreen.tsx` | Session orchestrator (wires components) |
| `screens/SettingsScreen.tsx` | App settings and version info |
| `screens/OnboardingScreen.tsx` | Initial onboarding flow |
| `screens/HistoryScreen.tsx` | Conversation history browsing and resume |
| `screens/PermissionHistoryScreen.tsx` | Permission request history viewer |
| `components/ChatView.tsx` | Message list, tool bubbles, plan approval card |
| `components/TerminalView.tsx` | xterm.js terminal emulator (WebView) |
| `components/xterm-html.ts` | Inline HTML template for xterm.js WebView |
| `components/xterm-bundle.generated.ts` | Generated xterm.js + FitAddon bundle |
| `components/InputBar.tsx` | Text input with send/interrupt + mic button |
| `components/SettingsBar.tsx` | Collapsible bar: model/permission/cost/agents |
| `components/SessionPicker.tsx` | Horizontal session tab strip |
| `components/MarkdownRenderer.tsx` | Markdown parsing + inline code highlighting |
| `components/CreateSessionModal.tsx` | New session creation dialog |
| `components/DiffViewer.tsx` | Git diff modal with file list and line-level changes |
| `components/FileBrowser.tsx` | Project file browser with syntax-highlighted viewer |
| `components/FolderBrowser.tsx` | Folder selection dialog for session cwd |
| `components/ImageViewer.tsx` | Image preview modal |
| `components/LockScreen.tsx` | Biometric authentication lock screen |
| `components/PermissionDetail.tsx` | Permission request detail rendering |
| `components/SessionNotificationBanner.tsx` | Session status notifications |
| `components/DevPreviewBanner.tsx` | Dev server preview tunnel banner |
| `components/WebTasksPanel.tsx` | Cloud tasks panel/list |
| `store/connection.ts` | Zustand state store (ConnectionPhase, actions) |
| `store/message-handler.ts` | WS message handling logic (auth flow, events) |
| `store/persistence.ts` | State persistence (saved connections, view mode) |
| `store/types.ts` | TypeScript type definitions |
| `store/utils.ts` | Store utility functions |
| `hooks/useSpeechRecognition.ts` | Voice-to-text input hook |
| `hooks/useBiometricLock.ts` | Biometric authentication hook |
| `hooks/useLayout.ts` | Layout and keyboard handling hook |
| `notifications.ts` | Push notification registration |
| `constants/colors.ts` | Shared color palette |
| `constants/icons.ts` | Shared icon constants |

### Dashboard Frontend (`packages/dashboard/src/`)

The web dashboard is a React + Vite SPA served by the Node.js server. It shares the same WebSocket protocol as the mobile app.

| File | Purpose |
|------|---------|
| `src/App.tsx` | App root — routing, WebSocket setup, theme |
| `src/main.tsx` | Vite entry point |
| **Components** | |
| `src/components/ChatView.tsx` | Message list with streaming, tool bubbles |
| `src/components/ChatMessage.tsx` | Individual message bubble with markdown |
| `src/components/InputBar.tsx` | Text input with slash commands, file attachments |
| `src/components/TerminalView.tsx` | xterm.js terminal emulator |
| `src/components/MultiTerminalView.tsx` | Multi-tab terminal container |
| `src/components/Sidebar.tsx` | Session list, navigation, resize; hosts the pluggable bottom panel slot |
| `src/components/SidebarPanelSlot.tsx` | Pluggable bottom-panel slot (tab strip, collapse, drag/keyboard resize) — see "Sidebar panel slot" below |
| `src/components/SidebarTokenView.tsx` | First slot occupant: token-usage view (aggregate totals, cache-hit ratio, per-provider + per-session breakdown) |
| `src/components/SessionBar.tsx` | Session tab strip |
| `src/components/StatusBar.tsx` | Connection status, cost, model info |
| `src/components/FooterBar.tsx` | Bottom bar with actions |
| `src/components/SettingsPanel.tsx` | Settings configuration panel |
| `src/components/CommandPalette.tsx` | Keyboard-driven command palette |
| `src/components/SlashCommandPicker.tsx` | Slash command autocomplete picker |
| `src/components/FilePicker.tsx` | File attachment picker |
| `src/components/FileBrowserPanel.tsx` | VSCode-style collapsible file-tree navigator (#6470) + read-only syntax-highlighted viewer. Opt-in IDE nav (`features.ide`): go-to-definition (cmd+click), find-references (alt+click), symbol panel, Cmd+P quick-open, Cmd+Shift+F find-in-project |
| `src/components/fileTreeLogic.ts` | Pure tree helpers for FileBrowserPanel (expand/collapse, breadcrumbs, visible-tree flattening) |
| `src/components/DiffViewerPanel.tsx` | Git diff viewer with file list |
| `src/components/DirectoryBrowser.tsx` | Directory navigation for session cwd |
| `src/components/CheckpointTimeline.tsx` | Checkpoint list with timeline UI |
| `src/components/ConversationSearch.tsx` | Conversation history search |
| `src/components/PermissionPrompt.tsx` | Permission request dialog |
| `src/components/QuestionPrompt.tsx` | User question prompt dialog |
| `src/components/PlanApproval.tsx` | Plan mode approval UI |
| `src/components/ToolBubble.tsx` | Tool use/result display bubble |
| `src/components/ImageThumbnail.tsx` | Image preview thumbnail |
| `src/components/AttachmentChip.tsx` | File attachment chip display |
| `src/components/AgentMonitorPanel.tsx` | Background agent status panel |
| `src/components/CreateSessionModal.tsx` | New session creation dialog |
| `src/components/CreateSessionPanel.tsx` | Session creation form panel |
| `src/components/Modal.tsx` | Reusable modal component |
| `src/components/Toast.tsx` | Toast notification component |
| `src/components/NotificationBanners.tsx` | Session notification banners |
| `src/components/ReconnectBanner.tsx` | Reconnection status banner |
| `src/components/SplitPane.tsx` | Resizable split pane layout |
| `src/components/ShortcutHelp.tsx` | Keyboard shortcut help overlay |
| `src/components/ServerPicker.tsx` | Multi-server connection picker |
| `src/components/QrModal.tsx` | QR code display modal |
| `src/components/ConsolePage.tsx` | Console page with connection info |
| `src/components/LogPanel.tsx` | Server log panel with filtering |
| `src/components/LoadingScreen.tsx` | Loading state skeleton |
| `src/components/SessionLoadingSkeleton.tsx` | Session loading skeleton |
| `src/components/WelcomeScreen.tsx` | Initial welcome/connect screen |
| `src/components/ErrorScreen.tsx` | Error state display |
| `src/components/ThinkingDots.tsx` | Animated thinking indicator |
| **Hooks** | |
| `src/hooks/useGlobalShortcuts.ts` | Global keyboard shortcut handler |
| `src/hooks/usePathAutocomplete.ts` | Path autocomplete for directory input |
| `src/hooks/usePermissionNotification.ts` | Permission request notification hook |
| `src/hooks/useTauriEvents.ts` | Tauri event listener bridge |
| `src/hooks/useTauriIPC.ts` | Tauri IPC command bridge |
| **Store** | |
| `src/store/connection.ts` | Zustand WebSocket store (mirrors app store) |
| `src/store/message-handler.ts` | WS message handling (shared protocol) |
| `src/store/persistence.ts` | LocalStorage state persistence |
| `src/store/server-registry.ts` | Multi-server connection registry |
| `src/store/commands.ts` | Command palette command registry |
| `src/store/mru.ts` | Most-recently-used tracking |
| `src/store/crypto.ts` | Client-side encryption (X25519/XSalsa20-Poly1305) |
| `src/store/token-crypto.ts` | Token encryption for secure storage |
| `src/store/types.ts` | TypeScript type definitions |
| `src/store/utils.ts` | Store utility functions |
| **Utils** | |
| `src/utils/auth.ts` | Authentication utilities |
| `src/utils/attachment-utils.ts` | File attachment processing |
| `src/utils/image-utils.ts` | Image processing utilities |
| **Theme** | |
| `src/theme/tokens.ts` | Generated design tokens (colors, spacing) |

#### Sidebar panel slot (#4303)

The left sidebar is split into two stacked sections: the existing session tree
on top and a **pluggable panel slot** (`SidebarPanelSlot`) below it. The slot
manages the tab strip, collapse toggle, collapsed-header live metric, and
drag/keyboard resize so individual views don't have to.

Views are registered **declaratively** — adding one is a one-entry append to the
`panelViews` array in `Sidebar.tsx`, with no changes to slot code. Each view is a
`SidebarPanelView`:

```ts
interface SidebarPanelView {
  id: string                                 // stable id, used for persistence + selection
  label: string                              // tab strip label
  render: () => ReactNode                    // body, rendered only when selected
  collapsedHeaderMetric?: () => ReactNode    // one live metric shown when the panel is collapsed
}
```

Slot state — selected view id, collapsed flag, and height — is persisted through
the existing scoped-persistence layer (`chroxy_persist_sidebar_panel_{view,collapsed,height}`)
so it survives reload. A stale `selectedViewId` (e.g. a view removed in a later
build) falls back to the first registered view rather than rendering empty.

The **token-usage view** (`SidebarTokenView`) is the first occupant: it reads the
in-memory `cumulativeUsage` carried on each `SessionInfo` (no new wire/event work)
and renders aggregate totals, a cache-hit ratio, a per-provider breakdown, and a
click-to-activate per-session breakdown. claude-tui sessions surface `—` with a
tooltip since their PTY interface exposes no token counts. Future occupants (MCP
status, skills registry, slash-command palette, etc.) slot in the same way.

### Store Core (`packages/store-core/`)

Shared store logic extracted for reuse between mobile app and dashboard.

| File | Purpose |
|------|---------|
| `src/index.ts` | Package entry point — re-exports |
| `src/platform.ts` | Platform detection (web, mobile, desktop) |
| `src/storage.ts` | Cross-platform storage abstraction |
| `src/user-input-handler.ts` | User input processing and validation |

### Desktop App (`packages/desktop/`)

Tauri tray application wrapping the web dashboard with native integrations.

| File | Purpose |
|------|---------|
| `src-tauri/src/main.rs` | Application entry point |
| `src-tauri/src/lib.rs` | Module declarations, tray menu, app lifecycle |
| `src-tauri/src/server.rs` | ServerManager — spawn/monitor Node.js server process |
| `src-tauri/src/config.rs` | Read `~/.chroxy/config.json` subset for desktop |
| `src-tauri/src/settings.rs` | DesktopSettings — persist to `~/.chroxy/desktop-settings.json` |
| `src-tauri/src/node.rs` | Node.js discovery and version validation (≥22) |
| `src-tauri/src/platform.rs` | Cross-platform path and environment utilities |
| `src-tauri/src/qrcode.rs` | QR code generation from connection URL |
| `src-tauri/src/setup.rs` | First-run setup and config initialization |
| `src-tauri/src/window.rs` | Window management (show/hide/navigate) |

### Docs

| File | Purpose |
|------|---------|
| `CLAUDE.md` | Essential dev workflow and conventions |
| `docs/architecture/reference.md` | This file — detailed component/protocol reference |
| `docs/architecture/claude-channels-provider-spike.md` | Spike findings + go/no-go for the proposed `claude-channel` provider (#3951) |
| `packages/server/src/channels/PACKAGING.md` | Plugin-packaging plan for `chroxy-channel` (marketplace path that removes the dev flag, #3956) |
| `docs/providers.md` | Per-provider setup, capability matrix, and known limits (incl. `claude-channel` research preview) |
| `docs/named-tunnel-guide.md` | Named tunnel setup guide |
| `docs/self-hosting-guide.md` | Self-hosting requirements and deployment |
| `docs/guides/container-isolation.md` | Container isolation guide (sandbox, Docker, combined) |

## Monorepo layout

**Architecture:** Monorepo with npm workspaces

```
chroxy/
├── packages/
│   ├── server/       # Node.js daemon + CLI (ES modules, no TypeScript)
│   ├── app/          # React Native mobile app (TypeScript, Expo 55)
│   ├── desktop/      # Tauri tray app (Rust, wraps the dashboard)
│   ├── dashboard/    # Web dashboard (React + Vite, served by the server)
│   ├── protocol/     # Shared protocol types and Zod schemas (@chroxy/protocol)
│   ├── store-core/   # Shared store logic and crypto (@chroxy/store-core)
│   ├── design-tokens/# Design tokens → generated dashboard theme.css/tokens.ts (@chroxy/design-tokens)
│   └── claude-hooks/ # Hook emitters for external Claude Code sessions (@chroxy/claude-hooks)
├── docs/            # Setup guides, architecture
└── scripts/         # Install helpers
```
