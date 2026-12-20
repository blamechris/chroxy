# Agent API

An external agent normally runs [`chroxy agent-control --stdio`](guides/agent-control.md) as an MCP subprocess. The subprocess uses the daemon's WebSocket for session control. HTTP provides discovery, status and integration callbacks. Creating a session, sending model input, listing sessions and reading session events are WebSocket operations.

## Credentials and network boundaries

| Credential | Authority |
| --- | --- |
| Primary API token | Host-wide WebSocket access and primary HTTP routes. The local adapter reads it from the daemon's private `connection.json` and dials `127.0.0.1`. For an explicit remote URL, the adapter reads the token from `CHROXY_AGENT_CONTROL_TOKEN`. |
| Pairing token | A session-bound token is limited to that session and explicitly scoped HTTP routes. Unbound linking credentials follow the daemon's pairing policy. Primary-only routes refuse pairing credentials. |
| Per-session hook secret | Permission-hook callbacks. The daemon resolves the secret to its registered session. Legacy fallback uses an unscoped bearer when no hook secrets are registered. |
| Daemon ingest secret | Event and mailbox ingestion. Status declarations through event ingestion are subject to the separate declared-status authority checks. |
| Agent principal | Local WebSocket only. Authentication, scope checks and read plumbing exist. New grants through the CLI are disabled, and the shipped MCP adapter uses the primary-token path. See [#9112](https://github.com/blamechris/chroxy/issues/9112). |

The standard HTTP and WebSocket listener is shared with the dashboard and mobile client. The daemon defaults to an all-interface bind. Set `--host 127.0.0.1` to restrict the listener to loopback while keeping authentication enabled. `--no-auth` forces loopback. The shell approval listener separately binds to loopback and checks the socket peer address. Agent principal authentication and principal administration use the strict locality helper, which requires a loopback socket peer and rejects proxy-family header indicators.

Use HTTPS or WSS off-host. The WebSocket bearer is sent in the first `auth` frame, before optional application-layer encryption and identity verification. The adapter refuses remote plain WS by default and redacts the bearer from public results and logs. HTTP bearer clients use the `Authorization` header. See [bearer authority](security/bearer-token-authority.md), [encryption threat model](security/encryption-threat-model.md) and [RFC 6750 §5](https://www.rfc-editor.org/rfc/rfc6750.html#section-5).

Coverage below names files under [`packages/server/tests`](../packages/server/tests/) unless otherwise specified. It describes checked-in coverage, including the fixture boundary where applicable.

## MCP tools

Every call uses the adapter's daemon connection. The stdio host controls access to the subprocess. Mutation tools are unavailable under `--read-only`, including when called by name. Session-targeted mutations require a session created by that MCP process. Ownership survives a reconnect within the process and is lost when the MCP process restarts.

| Tool | Operation and limits | Coverage |
| --- | --- | --- |
| `chroxy_daemon_info` | Return safe server/version/capability metadata and adapter staleness. | `agent-control/mcp-stdio.test.js`, `agent-control/staleness-warning.test.js` |
| `chroxy_list_sessions` | List visible sessions, observed versus requested model, and daemon busy state. | `agent-control/client-real-server.test.js`, `agent-control/client-guards.test.js` |
| `chroxy_create_session` | Create an ordinary session. Accepts an initial `approve`, `acceptEdits` or `plan` mode. Refuses explicit user-shell and Auto requests and sends `skipPermissions: false`. Waits for a correlated response and checks the reported model. | `agent-control/client-guards.test.js`, `agent-control/mcp-dispatch.test.js` |
| `chroxy_send_input` | Send text to an owned session. Return the daemon's input acknowledgment and delivery metadata. Refuses unresolved model expectations unless acknowledged explicitly. | `agent-control/client-real-server.test.js`, `agent-control/client-guards.test.js` |
| `chroxy_get_events` | Read or long-poll a bounded, normalized event log for a visible session. Returns a continuation cursor and gap information. | `agent-control/events.test.js`, `agent-control/client-real-server.test.js` |
| `chroxy_interrupt_session` | Best-effort interrupt of an owned session. | `agent-control/client-guards.test.js`, `agent-control/mcp-dispatch.test.js` |
| `chroxy_set_thinking_level` | Change an owned session's effort. Errors are request-correlated. Success is inferred from the session's level broadcast, with weaker confirmation when clearing the override. | `agent-control/client-guards.test.js`, `agent-control/mcp-stdio.test.js` |
| `chroxy_respond_permission` | Answer an observed, pending tool-permission request with allow or deny. Allow requires an eligible tool and a known non-floored prompt. An independently resolved request can report another caller's decision. | `agent-control/permission-policy.test.js`, `agent-control/floored-e2e.test.js`, `agent-control/client-guards.test.js` |
| `chroxy_set_permission_mode` | Where advertised by `tools/list` and supported by the daemon, change an owned session to `approve`, `acceptEdits` or `plan` and wait for confirmation. | `agent-control/client-real-server.test.js`, `agent-control/mcp-dispatch.test.js` |
| `chroxy_close_session` | Where advertised and supported, close an owned idle session and wait for confirmed removal. The last remaining daemon session is protected. | `agent-control/client-real-server.test.js`, `agent-control/mcp-dispatch.test.js` |

## Session WebSocket messages

The source contracts are [client schemas](../packages/protocol/src/schemas/client.ts), [server schemas](../packages/protocol/src/schemas/server.ts), [authentication](../packages/server/src/ws-auth.js) and the [bound-client policy](../packages/server/src/bound-client-policy.js). The table covers agent-control exchanges and direct session-driving operations for primary and pairing bearer credentials. Host administration, editors, terminals, and dashboard features have their own handlers.

| Client → daemon | Replies or events | Authorization and behavior | Coverage |
| --- | --- | --- | --- |
| `auth` | `auth_ok`, `auth_fail` | Present the token and capabilities. Credentials select different dispatch and visibility policies. | `ws-server-auth.test.js`, `principal-auth-wiring.test.js` |
| `key_exchange` | `key_exchange_ok` or handshake error | Authenticated connection completing the optional discrete exchange. Eager exchange uses keys in `auth` and `auth_ok`. | `agent-control/crypto-public-paths.test.js`, `principal-transport.test.js` |
| `ping` | `pong` | Transport heartbeat and adapter startup fence. Transport handling is separate from app dispatch. | `agent-control/client-real-server.test.js`, `principal-transport.test.js` |
| `list_sessions` | `session_list` | Authenticated. Pairing-bound callers get their session only. The daemon also broadcasts roster updates. | `ws-server.test.js`, `agent-control/client-real-server.test.js` |
| `create_session` | `session_switched`, `session_error`, or `shell_pending_approval`, echoing the optional `requestId` | Host-authority session creation. Validates cwd and provider/options. A successful reply assigns the session ID. Subsequent provider boot failures are separate lifecycle events. The raw user-shell pathway can require separate host approval. | `ws-server.test.js`, `agent-control/client-guards.test.js`, `shell-approval-request-id.test.js` |
| `switch_session` | `session_switched`, session snapshot and replay, or `session_error` | Authenticated and subject to session binding. Sets the connection's active session. | `ws-server.test.js`, `ws-history.test.js` |
| `subscribe_sessions`, `unsubscribe_sessions` | `subscriptions_updated`, session snapshots/replay when subscribing | Authenticated. Scoped callers only receive their bound session. Subscriptions and active session determine live delivery. The adapter serializes its subscription exchanges. | `ws-server.test.js`, `agent-control/client-real-server.test.js` |
| `input` | `input_ack`, queue/progress events, provider output | Authenticated and session-scoped. The adapter uses an explicit target and a `clientMessageId`. Admission confirms delivery status, and task completion must be checked in events. | `ws-server.test.js`, `agent-control/client-real-server.test.js`, `agent-control/client-guards.test.js` |
| `interrupt` | Provider lifecycle events or a session error | Authenticated and subject to binding and the daemon's interrupt checks. The legacy path has no correlated acknowledgment. | `ws-server.test.js`, `agent-control/client-guards.test.js` |
| `set_permission_mode` | `permission_mode_changed`, coded error or `confirm_permission_mode` for Auto | Authenticated and subject to session binding, provider support and the daemon's Auto checks. Daemon broadcasts the mode it verified after the setter. When `sessionActionAckV1` is advertised, send `requestAck: true` and a `requestId` for a direct `session_action_ack` on success. | `ws-message-handlers.test.js`, `ws-server-permissions.test.js`, `permission-mode-support.test.js` |
| `set_thinking_level` | `thinking_level_changed` or correlated error | Authenticated and subject to session binding and provider support. | `agent-control/client-guards.test.js`, `ws-history.test.js` |
| `set_model` | `model_changed` or correlated error | Authenticated and subject to session binding, provider model roster and whether the session can switch at that moment. | `ws-message-handlers.test.js`, `ws-server.test.js` |
| `request_session_context` | `session_context` or `session_error` | Authenticated. Reads context for the explicit or active session. A pairing-bound caller is limited to its session. | `handlers/conversation-handlers.test.js`, `session-context.test.js` |
| `request_full_history` | `history_replay_start`, replayed events, `history_replay_end` or error | Authenticated and session-scoped. Rebuilds the live session view from retained history. | `ws-history.test.js`, `conversation-full-history-replay.test.js` |
| `list_conversations`, `search_conversations` | `conversations_list`, `search_results` or `session_error` | Authenticated. Discovers saved provider conversations. A pairing-bound caller only receives results for the conversation associated with its session within that session's working directory. | `ws-server.test.js`, `handlers/conversation-handlers.test.js` |
| `request_conversation_transcript` | `history_replay_start`, replayed `message` events, `history_replay_end` or `session_error` | Authenticated. Validates the conversation ID and resolves its provider. A pairing-bound caller is limited to the conversation associated with its session. | `conversation-transcript-replay.test.js`, `transcript-provider-resolution.test.js` |
| `resume_conversation` | `session_switched` or `session_error` | Host-authority creation from a resumable provider conversation. Validates conversation ID and project path. | `ws-server.test.js` |
| `list_archived_sessions`, `get_archived_session_history` | `archived_sessions_list`, `archived_session_history` or `session_error` on refused access | Unbound host authority. Lists archived sessions or pages through one archive's history. | `session-handlers-archive.test.js` |
| `get_failed_restore_history` | `failed_restore_history` or `session_error` on refused access | Unbound host authority. Reads retained history for a session whose restoration failed. | `session-handlers-failed-restore.test.js`, `session-manager-failed-restore-history.test.js` |
| `restore_archived_session` | `restore_archived_session_result` | Host-authority restoration of a native conversation or a new thread from an archive. | `session-handlers-archive-restore.test.js`, `principal-dispatch-wiring.test.js` |
| `permission_response` | `permission_resolved`, `permission_expired` or error | Authenticated with server-side session, prompt and consent checks. The MCP owner, tool and floor checks narrow the raw host-token path. | `permission-response-parity.test.js`, `ws-server-permissions.test.js`, `agent-control/floored-e2e.test.js` |
| `user_question_response` | `permission_resolved` with `toolUseId` on accepted answers, or `QUESTION_NOT_DELIVERED` when stale | Authenticated viewer of the owning session. Distinct from a tool-permission prompt. | `question-answer-tooluseid.test.js`, `question-answered-broadcast.test.js` |
| `destroy_session` | `session_destroyed` and roster refresh, or a session error | Authenticated, including a pairing-bound caller closing its own session. Protects the last session and refuses a running one without the raw force flag. Can archive history and remove the session worktree. When `sessionActionAckV1` is advertised, a `requestId` requests a direct `session_action_ack` on success or a correlated error on refusal. | `ws-server.test.js`, `principal-dispatch-wiring.test.js` |

The adapter reads these notifications through the authenticated subscription. [The event normalizer](../packages/server/src/agent-control/events.js) filters and bounds payloads. `agent-control/events.test.js` covers retention, cursors and normalization.

| Notifications | Meaning |
| --- | --- |
| `message`, `tool_start`, `tool_input_delta`, `tool_result`, `result` | Normalized output, tool invocation and incremental arguments, tool outcome, and provider turn result. |
| `permission_request`, `permission_resolved`, `permission_expired` | Pending prompt, resolution including the decision when reported, and expiry. |
| `permission_mode_changed`, `confirm_permission_mode`, `model_changed`, `thinking_level_changed`, `available_models` | Current mode, Auto confirmation request, applied model/effort, and model choices. |
| `agent_busy`, `agent_idle`, `inactivity_warning` | Activity changes and a daemon warning about inactivity. |
| `plan_started`, `plan_ready`, `user_question`, `multi_question_intervention` | Plan generation and review, provider question, and provider-specific intervention for multiple questions. |
| `session_error`, `session_switched`, `session_destroyed`, `session_stopped`, `session_restore_failed`, `conversation_id` | Operation failure, active-session selection, removal, stopped provider, failed restoration, and provider conversation identity. |
| `history_replay_start`, `history_replay_end` | Bracket history replay so the client can distinguish replayed and live events. |

A reconnect starts a fresh cursor epoch. On a gap, reconcile state before taking an action based on the missed events. Treat a timed-out mutation as uncertain and check observed state before retrying it.

### Principal WebSocket messages

| Client message | Operation and authorization | Coverage |
| --- | --- | --- |
| `principal_subscribe`, `principal_unsubscribe`, `principal_events_read` | Observe tier. Attach via `principal_subscribed` and receive `principal_event` notifications. `principal_live_fence` marks the replay boundary and `principal_gap` reports a discontinuity or ended subscription. Detach without an acknowledgment or page the journal via `principal_events_page`. Reads and subscriptions are scoped per grant. | `principal-handlers.test.js`, `principal-journal.test.js`, `principal-journal-wiring.test.js` |
| `principal_pending_permissions` | Observe tier. Receive sanitized pending permissions via `principal_pending_permissions_result`. | `principal-pending-permissions.test.js` |
| `principal_sessions_snapshot` | Observe tier. Receive granted-session roster, status, blockers and model metadata via `principal_sessions_snapshot_result`. | `principal-sessions-snapshot.test.js` |
| `input`, `interrupt`, `create_session`, `destroy_session`, `permission_response` | Reserved for scoped mutation tiers by the policy. Current handlers stop at the principal gates and do not enter the host mutation path. | `principal-dispatch-wiring.test.js`, `principal-policy.test.js` |
| `principal_admin_list`, `principal_admin_revoke`, `principal_admin_disable`, `principal_admin_enable`, `principal_admin_grant` | Local primary operator. Returns `principal_admin_result`. Grant remains disabled. | `principal-admin-handlers.test.js`, `principal-agent-cmd.test.js`, `principal-kill-wiring.test.js` |

## HTTP routes

The shared listener's [route handler](../packages/server/src/http-routes.js) and the [HTTP auth roster test](../packages/server/tests/principal-http-roster.test.js) enumerate all of its route families. The roster tests primary-token admission and principal-token refusal on bearer routes. Additional coverage is listed below. The adapter has no HTTP calls in its session-control path.

| Route | Operation | Authority | Additional coverage |
| --- | --- | --- | --- |
| `OPTIONS` | CORS preflight | Public, with origin/method response rules | `http-routes.test.js` |
| `GET /`, `GET /health` | Daemon discovery/health and optional health challenge response | Public discovery. The proof requires a loopback peer without proxy-family header indicators. | `http-routes.test.js` |
| `GET /version`, `GET /metrics`, `GET /diagnostics` | Version, metrics and diagnostics | Unscoped daemon bearer | `http-routes.test.js`, `http-routes-scoped-token.test.js` |
| `GET /api/daemon/idle` | Check whether the daemon is idle | Loopback plus primary bearer | `daemon-idle.test.js`, `principal-http-roster.test.js` |
| `POST /api/sessions/:id/status` | Write a bounded declared-status record for a managed session | Primary or matching pairing-bound bearer. Bearer validity is rechecked after reading the body. | `declared-status-http.test.js`, `declared-status-authority.test.js` |
| `POST /api/events` | Ingest external-session events and authorized status declarations | Daemon ingest secret | `event-ingest.test.js`, `declared-status-authority.test.js` |
| `POST /api/mailbox`, `POST /api/mailbox/register` | Deliver mailbox notification/wakeup or register an address | Daemon ingest secret | `mailbox-route.test.js` |
| `GET /api/continuations` | Read recent continuation records | Primary bearer | `principal-http-roster.test.js` |
| `POST /api/github/webhook` | Process a GitHub event | Configured GitHub HMAC secret | `github-webhook.test.js` |
| `POST /permission`, `POST /permission-floor` | Hold a hook permission request or evaluate the hook floor | Registered session hook secret, with legacy bearer fallback as above | `permission-floor-route.test.js`, `agent-control/floored-e2e.test.js` |
| `POST /permission-response` | Resolve a tool-permission prompt over HTTP | Primary or matching pairing-bound bearer. Checks pending prompt, binding and consent. | `permission-response-parity.test.js`, `http-routes-scoped-token.test.js` |
| `GET /connect`, `GET /pairing-code`, `POST /pair-discord`, `GET /qr`, `GET /qr/session/:id` | Connection material and device pairing | Primary bearer | `http-routes.test.js`, `http-routes-scoped-token.test.js` |
| `GET /api/paired-devices`, `DELETE /api/paired-devices`, `DELETE /api/paired-devices/:id` | List/revoke paired devices | Primary bearer | `http-routes.test.js` |
| `GET /api/snapshots`, `DELETE /api/snapshots/:slug`, `GET /api/pool/stats` | Snapshot and pool operations | Unscoped bearer for reads, primary for deletion | `http-routes.test.js`, `http-routes-scoped-token.test.js` |
| `POST /api/pages`, `GET /api/pages`, `DELETE /api/pages/:slug` | Publish, list or delete Pages | Primary bearer | `http-routes.test.js`, `principal-http-roster.test.js` |
| `GET /p/:slug[/asset]` | Read a published Page or its asset | Public share slug, with feature and rate-limit checks | `http-routes.test.js` |
| `GET /mcp/oauth/callback` | Complete an MCP OAuth callback | Valid callback state, no bearer | `http-routes.test.js` |
| `GET /assets/*`, `GET /dashboard/assets/*`, `GET /dashboard[/...]` | Serve application bundles or dashboard | Public assets, dashboard auth for HTML | `http-routes.test.js`, `principal-http-roster.test.js` |
| `GET /api/shell/pending`, `POST /api/shell/approve?id=<approvalId>`, `POST /api/shell/deny?id=<approvalId>` | Pending host-shell approval on a separate listener | Loopback plus primary bearer with authentication enabled. Explicit `--no-auth` retains the loopback requirement. | `shell-approval-gate.test.js` |

## Review notes and gaps

- Session creation resolves and checks the cwd against daemon policy before provider/worktree setup. The adapter passes model input as a WebSocket string. Shell-style tool approvals have an explicit opt-in and remain distinct from the protected-path decision. See [the permission floor](security/permission-floor.md) and [the adapter's approval policy](guides/agent-control.md#answering-permissions-is-a-human-level-decision).
- The protected-path floor runs through both in-process and hook-routed permission handling. The encrypted adapter tests cover refusal of a floor-forced approval and an allowed ordinary tool. The floor forces a prompt; it is one part of the trust model for a primary-token client.
- The encrypted lifecycle test covers session creation, permission mode, input admission, event reading, permission answers and close through MCP. This uses a fixture provider, so it exercises the daemon and adapter without a live model. See [#9861](https://github.com/blamechris/chroxy/issues/9861) and [#9860](https://github.com/blamechris/chroxy/issues/9860) for rollout status.
- The adapter can observe an interactive question but cannot submit an answer through MCP. Follow [#9862](https://github.com/blamechris/chroxy/issues/9862). Competing tool-permission answers are tracked in [#8927](https://github.com/blamechris/chroxy/issues/8927).
