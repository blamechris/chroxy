# agent-control — external agent harness over chroxy's own protocol

## What this is

`agent-control` is a thin [MCP](https://modelcontextprotocol.io) adapter that lets an
**external agent harness** — Codex, Claude, Gemini, or anything else that speaks MCP —
drive an **ordinary chroxy session** as a set of tools. It is not a new control plane: it
reuses the daemon's existing authenticated WebSocket protocol (auth, E2E encryption,
session lifecycle, the `input_ack` admission contract) end to end. The implementation is
`packages/server/src/agent-control/{client.js,events.js,mcp-server.js}`, run via
`chroxy agent-control --stdio` (`packages/server/src/cli/agent-control-cmd.js`).

**This running Codex/Claude session cannot hot-load this MCP server into itself.** It must
be added to the **MCP host's own configuration** — the CLI or app that spawned *you* — and
started by that host as a subprocess talking stdio. See "Host configuration" below.

## Watch with an agent's own sign-in

First [create a Watch sign-in](agent-read-only-access.md) in an owner terminal.
Give the MCP host its token **file path**, keeping the file owner-only (0600).
For a client with a JSON MCP configuration:

```json
{
  "mcpServers": {
    "chroxy-watch": {
      "command": "chroxy",
      "args": ["agent-control", "--stdio", "--principal", "--token-file", "/absolute/config/agents/codex.token"]
    }
  }
}
```

`CHROXY_AGENT_TOKEN_FILE` can name the file instead (an empty value is unset). If it and `--token-file`
name different files, startup is refused. This mode uses the existing sign-in
file reader and connects to this machine's local daemon, using the same address
lookup as `chroxy agent check`. Use `--port <port>` if no local port was recorded.
Remove `--url` and `CHROXY_AGENT_CONTROL_URL`; URL overrides are refused.
It never uses the host token or `CHROXY_AGENT_CONTROL_TOKEN`, including when the
file is missing, unsafe, expired or revoked. Windows gives the same refusal as
sign-in creation, which is unsupported there.
The MCP host can start before Chroxy is running; calls report that it is not
running and retry the local lookup on the next call. A missing token file may
mean the sign-in was revoked; unsafe or malformed files refuse startup.

The five tools are `chroxy_list_sessions`, `chroxy_get_events`,
`chroxy_pending_permissions`, `chroxy_wait_events` and `chroxy_daemon_info`.
Changing tools are absent and direct calls are refused. The daemon checks which
sessions this sign-in may read. A server running without sign-in is refused:
limited sign-ins do not limit anything there.

Pass a returned opaque cursor back unchanged to read newer events.
`chroxy_wait_events` accepts up to 32 session ids and waits at most 60 seconds
(65 seconds for the whole call, including reads). Only one wait runs per
connection, and its subscription ends on every exit. Gaps mean some events
could not be served; an empty result or timeout never means the work finished.
The daemon allows up to 120 messages per minute per sign-in including burst allowance; `RATE_LIMITED` includes `retryAfterMs`, and cleanup retries within the call budget or closes the connection to end its subscription.
Unavailable caller-supplied session ids are listed in `unavailable` without
distinguishing missing sessions from sessions outside the grant. When ids are
omitted, previous cursors take priority for the 32 places; `sessionsTruncated`
says when visible sessions were left out. The event limit is shared across
sessions so one busy session cannot consume every other session's share.

Watch guides agents that follow the rules. It does not contain a program
running as the same user, which can read the host's credentials. Use a separate
user, container or sandbox without those credentials when containment is needed.
Without `--principal`, the existing host-token mode below still applies and
prints a one-line notice pointing to Watch.

## Relationship to existing epics

This is a bounded foundation, not a replacement for any of the following — each owns a
different problem this adapter deliberately does not solve:

- **#7823 (durable task/handoff identity)** — out of scope here. Precisely what does and
  doesn't survive: a **transport reconnect within the same running MCP-server process**
  (the WS connection drops and `ClientManager` reconnects) carries recorded **model
  expectations** forward — a session `chroxy_create_session` created earlier is still
  gated on the model it was created with. It does **not** carry the **event history**
  forward: every reconnect mints a fresh cursor epoch (see `events.js`), so a cursor from
  before the reconnect reports `gap: true, gapReason: 'connection_reset'` rather than
  silently resuming. Model expectations also survive a **daemon restart** if the same MCP
  process reconnects; restarting the **MCP-server process** discards the map. This adapter
  has no durable notion of "this session belongs to this task". Durable task/handoff
  identity across process restarts is #7823's job.
- **#7437 (universal mailbox)** — a different surface entirely (notification/wakeup
  delivery into an idle session via the ingest secret). `agent-control` does not touch it
  and does not replace it.
- **epic #6691 (in-daemon orchestration)** — `agent-control` is an **external** client
  process, not an orchestration engine living inside the daemon. It has no scheduler and no
  task database, and does not spawn or supervise other sessions on the daemon's behalf. It
  CAN list/create/drive multiple ordinary sessions concurrently on one daemon connection —
  correlated calls (`chroxy_send_input`, `chroxy_get_events`, `chroxy_respond_permission`)
  for different sessions may be in flight at the same time. The adapter serializes
  `list_sessions`, `create_session`, and `subscribe_sessions` per connection. On daemons
  advertising `sessionRosterRequestIdV1`, list and subscribe each match the reply to its
  own request and can time out without resetting the connection. Creation already uses a
  separate request ID capability.

## Tools

| Tool | Mutates? | What it does |
|---|---|---|
| `chroxy_daemon_info` | no | Safe daemon metadata (server/protocol version, encryption mode, a bounded capabilities map) plus an `adapter` block describing this build and its staleness (see "Pinned bundle"). Never the raw `auth_ok` frame or `connection.json`. |
| `chroxy_list_sessions` | no | Lists ordinary sessions, each annotated with `modelStatus: { requested, observed, unknown, mismatch }`. |
| `chroxy_create_session` | **yes** | Creates a session. Refuses `provider: 'user-shell'` and any `skipPermissions` option; always sends `skipPermissions: false` explicitly regardless of the daemon's own default. |
| `chroxy_set_permission_mode` | **yes** | Sets `approve`, `acceptEdits` or `plan` on an owned session. Returns `applied` when the daemon confirms its recorded mode, `rejected` if it refuses, or `uncertain` if confirmation is lost. |
| `chroxy_close_session` | **yes** | Closes an owned idle session and waits for the daemon's confirmation. A running session, the last remaining session, or a worktree with unsaved work is refused. The daemon can archive history and remove a clean worktree on close. Retained events remain readable on the same connection. |
| `chroxy_send_input` | **yes** | Sends text input, returns the daemon's correlated `input_ack` verbatim. *Session-owned* (see below): a session this process did not create is refused with `reason: 'not_owned'`, before any network I/O. Gated on a fresh model-status check when the session has a recorded model expectation (see "Model truth" below). |
| `chroxy_get_events` | no | Bounded, cursor-based read of a session's retained, normalized event log. Observing is unrestricted — any session this connection can subscribe to, not only ones this process created. |
| `chroxy_interrupt_session` | **yes** | Best-effort interrupt (the protocol has no correlated ack for this). *Session-owned*: same `not_owned` refusal as `chroxy_send_input`. |
| `chroxy_set_thinking_level` | **yes** | Requests a thinking/effort level (or `null` to clear) through the native `set_thinking_level` message; the daemon validates against the model roster. *Session-owned*: same `not_owned` refusal. Returns `applied` (only on a broadcast naming the requested level, with `effective` only when the daemon reported it), `rejected` (daemon code/message) or `uncertain` (no match in time; `lastObservedLevel` if another level was seen). Clearing with `null` is best-effort: any effort broadcast for the session confirms it. Verify applied effort via `thinking_level_changed` events in `chroxy_get_events` (level/effective metadata only; thinking text stays excluded). |
| `chroxy_respond_permission` | **yes** | Answers an *observed, session-owned* pending permission request with `allow`/`deny` — never `allowAlways`. "Session-owned" means **created by `chroxy_create_session` in this same MCP-server process**; a prompt in any other session (one a human is driving, say) is refused with `reason: 'not_owned'` and left for its owner. `allow` is additionally refused for a never-delegable tool (`mcp_spawn`/`request_permissions`), a tool not on the allowlist (`reason: 'not_allowlisted'` — an MCP tool, `WebFetch`/`WebSearch`, `Task`/`Agent`, codex `mcp_elicitation`, or any tool this adapter doesn't recognize), a command-style tool without `--allow-command-approvals`, or a floor-forced request — see "Answering permissions is a human-level decision" below. |

**Session-owned, uniformly.** `chroxy_send_input`, `chroxy_interrupt_session`, `chroxy_set_thinking_level`,
`chroxy_respond_permission`, `chroxy_set_permission_mode`, and `chroxy_close_session` gate on the same ownership set (`_ownedSessions` in
`client.js`, via one shared `_ownershipRejection` check) — only a session this MCP-server
process created with `chroxy_create_session` may be mutated. `chroxy_create_session` itself
is exempt (it is the ownership *source*, not a session-targeting mutation), and
`chroxy_get_events`/`chroxy_list_sessions`/`chroxy_daemon_info` are exempt because observing
is never restricted — a planner may always see any session it can subscribe to; it may only
*change* one it created.

Under `--read-only`, mutation tools are both **absent from the tool
list** and **hard-refused if called directly** — the gate is enforced at dispatch time, not
merely by omission from `tools/list`.

## Security model

Full detail lives in [`docs/security/bearer-token-authority.md`](../security/bearer-token-authority.md)
and [`docs/security/encryption-threat-model.md`](../security/encryption-threat-model.md) — this
adapter does not introduce a new token class or widen what a token is allowed to do; the
daemon's existing authority checks are the actual floor. Watch uses a scoped, revocable credential enforced by the daemon
([`agent-principals.md`](../security/agent-principals.md)). The following describes
the existing host-token mode unless stated otherwise:

- The bearer token is held **in memory only** for the life of the process — never in argv,
  never logged, and redacted (exact match, plus the shared value-shape patterns) out of
  every tool result, error, and log line before it leaves the process.
- **Local is the default and the safe path**: it reads the daemon's `connection.json` for
  its `port` field and always dials `127.0.0.1` — **never** the public tunnel URL, even
  though `connection.json` may also contain one.
- A **remote** endpoint is never inferred. It requires an explicit `--url` (or
  `CHROXY_AGENT_CONTROL_URL`) plus `CHROXY_AGENT_CONTROL_TOKEN` in the environment, and the
  URL should be `wss://`. **A plain `ws://` URL to any host that is not loopback is refused
  at startup** (#7969) unless you pass `--allow-insecure-ws` — see "A pin does not protect
  the token" below for why, and "Running it" for the exact rule and the flag.
- E2E encryption is negotiated exactly as any other chroxy client (eager or discrete key
  exchange, per the daemon's `auth_ok`). Optional daemon-identity pinning via
  `--pin-identity <base64 key>` (or `CHROXY_AGENT_CONTROL_PIN`) refuses a handshake that
  lacks a valid signature over the offered exchange key, or that unexpectedly downgrades to
  no encryption — mirroring the daemon's own anti-downgrade behavior.
- **A pin does not protect the token.** The bearer token travels in the very first `auth`
  frame, before any key exchange and therefore before the pin can be checked (see
  "Auth Token Transmitted Before Encryption" in the
  [threat model](../security/encryption-threat-model.md)). A pin makes an impersonating
  endpoint's handshake fail and the session is refused — but by then the impersonator has
  the token. Only TLS keeps the token off the wire, so the CLI enforces it rather than
  merely advising it: `chroxy agent-control --stdio` **refuses to start** on a `ws://` URL
  whose host is not loopback, printing one line to stderr and exiting non-zero with nothing
  on stdout (it is a startup check, not a failure on the first tool call). The two ways out
  are `wss://`, or `--allow-insecure-ws` to accept that anyone on the path can read the
  token — only sensible on a network you trust. With the flag the process prints a
  `WARNING:` line at startup and runs normally.
- **Pinning the local daemon needs `encryptLocalhost`.** A genuine loopback connection gets
  the daemon's localhost plaintext bypass (same threat-model doc), so `auth_ok` offers no
  encryption and a pinned client refuses with `IDENTITY_PIN_REQUIRES_ENCRYPTION`. That is
  the pin failing closed, not a bug; set `encryptLocalhost: true` on the daemon to pin locally.
- **The local path uses the primary token.** `connection.json` (written `0600`) carries the
  daemon's primary API token, and this adapter authenticates with it — full host authority
  per [`bearer-token-authority.md`](../security/bearer-token-authority.md). It does not widen
  who can obtain that token (any process running as your user can already read the file),
  but every MCP host you register it with is handed that authority.
- **Frames that did not come from the authenticated daemon are discarded.** When the daemon
  requires encryption, a plaintext application frame received during the handshake (before
  `auth_ok`, or in the discrete key-exchange window) is dropped rather than recorded as an
  observed permission or event — an on-path injector cannot plant a prompt for the planner
  to answer. After the handshake, a plaintext frame closes the connection
  (`ENCRYPTION_DOWNGRADE`).

### Answering permissions is a human-level decision

`chroxy_respond_permission` lets the planner stand where a person would stand. `allow` runs
through **four gates, in this fixed order** — every one of them only ever narrows what
`allow` can do. `deny` bypasses gates 2-4 (never-delegable, allowlist, floor) but is still subject to ownership (gate 1): a `deny` for a session this process did not create is refused with `reason: 'not_owned'` like an `allow`:

1. **Ownership (enforced).** Only sessions this MCP-server process created can be answered;
   see the tool table. Ownership is recorded only from the reply to this process's own
   `create_session`: a `session_switched` naming a session that already existed before the
   create (the daemon re-homing this connection after someone deleted its active session) is
   not taken as that reply. The set is in memory, so after the MCP-server process restarts its
   earlier sessions become `not_owned` — their prompts time out and the daemon auto-denies,
   which fails closed.
2. **Never-delegable tools (enforced, #7973).** Two tools are refused `allow` **unconditionally
   — whatever `floored` says** — because they are high-authority independent of any path field:
   - `mcp_spawn`: an `allow` PERSISTS a permanent "trust this binary" MCP-server grant to disk
     (#4462).
   - `request_permissions` (codex's sandbox-scope escalation prompt).
   These are the exact `NOT_DELEGABLE_TOOLS` set exported from `permission-manager.js` and
   imported (never copied) by `agent-control/client.js` — `allow` refuses with
   `reason: 'not_delegable'`; `deny` still goes through. Checked before the allowlist and floor
   gates below, so neither of these two is ever merely reported as `not_allowlisted` or
   `floor_unknown`. **The daemon's own bypass-mode sweep (`autoAllowPending()` in
   `permission-manager.js`) now consults this SAME set (#7975)** — see "Bypass-mode auto-allow"
   below; the daemon and this adapter share one "never approve without a human" list.
3. **The tool allowlist (enforced, #7975 — inverted from an earlier denylist shape).** `allow`
   is permitted only for a tool this adapter can affirmatively confirm the protected-path
   floor FULLY inspects — every field of that tool's real input which selects the file(s) it
   reads or writes is one the floor looks at: `Read`, `Write`, `Edit`, `NotebookEdit`, or codex
   `apply_patch` (`FLOOR_ALLOWLISTED_TOOLS` — its own literal Set in `permission-manager.js`,
   a strict subset of `ACCEPT_EDITS_TOOLS`), plus command-style tools (`Bash`, `PowerShell`,
   `Monitor`, codex `shell` — `COMMAND_TOOLS`) when this MCP server was started with
   `--allow-command-approvals`. A `COMMAND_TOOLS` member without the flag is refused
   `reason: 'command_approval_disabled'`. **Everything else is refused
   `reason: 'not_allowlisted'`** — an MCP tool (`mcp__<server>__<tool>`, including one that runs
   commands), `WebFetch`/`WebSearch`, `Task`/`Agent`, codex `mcp_elicitation` (a connector-write
   confirmation), `Glob`/`Grep` (see below), and any future Claude Code tool this adapter does
   not yet recognize. This is the load-bearing fix from the original design: the protected-path
   floor inspects PATH-carrying input fields only (`file_path`/`path`/`notebook_path`, plus
   `apply_patch`'s `changes[]`), so `floored: false` on a tool with **no such field** means "the
   floor never looked at this tool's input at all" — not "this is safe". Under the old denylist
   (only `NOT_DELEGABLE_TOOLS` + `COMMAND_TOOLS` refused), that vacuous `false` read as safe, so
   a planner could `allow` an MCP tool that runs an arbitrary command, or an `mcp_elicitation`
   connector-write confirmation — exactly the class of decision the floor exists to put in
   front of a human.

   **`Glob` and `Grep` are excluded from the allowlist**, even though both are in
   `ACCEPT_EDITS_TOOLS` and both carry a `path` field the floor inspects. Each ALSO carries a
   second, file-selecting field the floor never looks at — `Grep`'s `glob`, `Glob`'s `pattern`
   — so a caller can leave `path` pointed at a wholly benign directory and use that second field
   to select a secret file directly. `Grep` is the sharper case: it returns the matched file's
   CONTENT, and measured against ripgrep 15.2.0, an explicit `--glob=.env` matches the dotfile
   even without `--hidden` (the flag that would normally be needed to search hidden files) — so
   `Grep({ path: '<benign dir>', glob: '.env', pattern: '.' })` returns live secret bytes while
   `isFlooredTarget` reports `floored: false`. `Glob` shares the same blind field but can only
   ever return a matched PATH NAME, never file bytes, so it cannot leak secret values by itself
   — it is excluded anyway for consistency with "meaningful for every allowlisted tool".
4. **The protected-path floor (enforced, #7968).** Even for a tool that passed gate 3, `allow`
   is refused unless the floor verdict is the **explicit** `false`. The
   [permission floor](../security/permission-floor.md) forces a *prompt* — never a deny — for
   secret reads (`.env`, key material) and for writes into config directories such as
   `.git/` and `.claude/`, so that a person decides. A daemon that implements #7968 marks
   every `permission_request` broadcast with `floored: true|false`. `chroxy_respond_permission`
   reads that flag off exactly the request it observed (never re-derived — a second
   implementation of the floor is exactly what `permission-floor.md` says not to build):
   - `floored: true` → `allow` refused with `reason: 'floored'`; `deny` still goes through.
   - `floored` **absent** (a daemon that predates #7968) → `allow` refused with
     `reason: 'floor_unknown'`, fail-closed — this adapter cannot tell a floored prompt from
     an ordinary one without the flag, so it refuses rather than guess. `deny` still goes
     through.
   - `floored: false` → an ordinary, allowlisted (or flagged command) prompt; `allow` proceeds.

   Practically: a daemon built from #7971 or later sends `floored` on every
   `permission_request` from both pipelines (and on the reconnect resend), so `allow` works
   for ordinary allowlisted prompts and a floored prompt is left for a person exactly as the
   floor intends. Pointed at an older daemon, every `allow` is refused — only `deny` and
   observation work.

### Bypass-mode auto-allow shares the same never-delegable set (#7975)

The daemon's `autoAllowPending()` (`permission-manager.js`) auto-approves every ordinary
outstanding permission request when a session switches into auto/bypass mode mid-turn (#3729
— the "panic button"). It already exempted `mcp_spawn` (via a per-request `mcpTrust` runtime
flag, since an `allow` there persists a permanent binary-trust grant) and any protected-path
prompt. It did **not** exempt a pending `request_permissions` prompt — codex's sandbox-scope
escalation — which carries neither of those markers, so it fell straight through to the
default allow branch: a session that flipped into bypass mode mid-turn silently granted a
sandbox-scope escalation the user never explicitly approved.

`autoAllowPending()` now consults `NOT_DELEGABLE_TOOLS` by tool name (recovered from
`_lastPermissionData`, since the pending entry itself carries no tool field) — the exact same
Set this adapter's `respondPermission` gate uses, so the daemon has one source of truth for
"never approve without a human," not two that can drift. A matching pending prompt is left
**genuinely pending** (the same treatment as a protected-path prompt): the original
`permission_request` broadcast already reached any connected client when the prompt was first
emitted, and `resendPendingPermissions` (`ws-permissions.js`) replays it to a reconnecting
client for as long as it stays in `_pendingPermissions` — nothing is silently granted or
silently dropped. `mcp_spawn` keeps its existing explicit-deny handling unchanged (its
`mcpTrust` branch is checked first), and an ordinary tool prompt still auto-allows exactly as
before. **This changes daemon behavior for every bypass-mode user**, not just agent-control
callers: previously, flipping a session into auto/bypass mode while a codex `request_permissions`
prompt was outstanding silently granted it; now it is left for a human.

## Running it

```bash
chroxy agent-control --stdio                        # local daemon, read-write
chroxy agent-control --stdio --read-only            # local daemon, mutation tools absent
chroxy agent-control --stdio --allow-command-approvals   # let the planner approve Bash/PowerShell/Monitor/codex shell too (logs a startup warning)
chroxy agent-control --stdio --url wss://your-tunnel-host --pin-identity <base64-key>
chroxy agent-control --stdio --url ws://192.168.1.5:8765 --allow-insecure-ws   # cleartext ws:// to another host: opt-in only, logs a startup WARNING
```

There is **no `--token` flag** — argv is visible to every other process on the machine via
`ps`. A remote connection's token comes **only** from `CHROXY_AGENT_CONTROL_TOKEN` in the
environment; the local (default) case needs no token anywhere in argv or config, since it
reads `connection.json` itself.

### Cleartext `ws://` is refused unless you opt in (#7969)

The bearer token is sent in the first `auth` frame, before any key exchange, so over plain
`ws://` to another host anyone on the network path can read it — and `--pin-identity` cannot
help, because the pin is only checked after the token has gone out. So a `ws://` `--url` is
**refused** at startup unless the host is loopback, which means exactly one of:

- `localhost` (case-insensitive);
- an IPv4 address in `127.0.0.0/8` (so `127.0.0.1`, `127.0.0.2`, and the shorthand `127.1`,
  which the URL parser expands to `127.0.0.1`);
- `[::1]`.

**Everything else counts as remote, and the check fails closed.** That includes spellings
that look local but are not: `localhost.` (trailing dot), `foo.localhost`,
`localhost.localdomain`, `127.0.0.1.evil.com`, `0.0.0.0`, `[::]`, and IPv4-mapped IPv6 such as
`[::ffff:127.0.0.1]`. `wss://` is never refused, to any host.

A refused start looks like this — one line on stderr, a non-zero exit, nothing on stdout. It
deliberately does not repeat your URL, host or token:

```
[chroxy-agent-control] refusing a remote ws:// endpoint: the bearer token is sent in cleartext in the first auth frame, before any key exchange, so anyone on the network path can read it, and an identity pin cannot protect it (the pin is only checked after the token has gone out). Use a wss:// URL, or pass --allow-insecure-ws to accept that risk on a network you trust.
```

To accept the risk on a network you trust, add `--allow-insecure-ws`. The process then prints
a `WARNING:` line saying the token will travel in cleartext and runs normally. Where the flag
cannot matter (the local default, a loopback `ws://` URL, any `wss://` URL) it prints a
`has no effect` line instead. A URL that fails validation for another reason (not a URL, a
non-`ws` scheme, embedded credentials) prints neither: the first tool call reports that error.

Boolean flags take no value. `chroxy agent-control` rejects stray arguments, so
`--allow-insecure-ws false` (or `0`) is an error — `error: too many arguments for
'agent-control'` on stderr, a non-zero exit, nothing on stdout — rather than being read as
"off" or, worse, silently turning the flag on. The same holds for `--allow-command-approvals`.

The flag is **argv-only — there is no environment-variable equivalent.** A URL configured
through `CHROXY_AGENT_CONTROL_URL` is held to the same rule, and still needs
`--allow-insecure-ws` in the arguments that start the process; an MCP host's `args` list is
where the decision is visible and reviewable.

**Not yet on npm.** `chroxy agent-control` has not shipped in a published `chroxy` release,
so the examples below invoke the CLI entry point directly with Node 22
(`node /absolute/path/to/chroxy/packages/server/src/cli.js agent-control --stdio`) rather
than `npx chroxy agent-control --stdio`. That form works once it ships in a published release.

### Pinned bundle

A host config may instead point at a single-file bundle, so the adapter does not depend on a
checkout. A bundle is frozen: it keeps running that code however far the daemon moves on.
Build one with the script, which stamps the commit and server version into it:

```bash
node scripts/build-agent-control-bundle.mjs [--out-dir DIR] [--allow-dirty]
```

It writes `agent-control-<12-char commit>.mjs` and a sibling `.json` manifest (commit, sha256,
server version, build time, entry), both mode 0600, into `~/.local/share/chroxy-agent-control`
by default, and prints the bundle path. It refuses to build from a `packages/` tree with
uncommitted changes unless `--allow-dirty`, and it never edits any MCP host's config: point
the host's `command`/`args` at the printed path (`node <printed path> --stdio ...`), and
rebuild and repoint after you update the daemon.

On the first connection of each process the adapter compares its build with the daemon's
and, if it may be stale, writes one `WARNING:` line to stderr (no token, URL, host or path in
it). The same verdict is the `adapter` block of `chroxy_daemon_info`:
`{ serverVersion, commit, source, staleness }`, where `source` is `bundle`, `checkout` or
`unknown`, and `staleness` is:

- `current`: same version, and the commits agree or one side does not know its commit;
- `behind`: the adapter's version is older than the daemon's. Tools or permission gates may
  be missing; rebuild;
- `differs`: same version but different known commits;
- `ahead`: the adapter is newer than the daemon (no warning);
- `unknown`: the adapter has no build identity (an unstamped or hand-made bundle), or a
  version could not be compared.

This only ever adds a warning and a field: it does not refuse to start or change any gate.

## Host configuration examples (token-free, local case)

> Claude Code and Gemini CLI syntax below has been independently verified against each
> host's official docs. The Codex example is verified against the installed `codex` CLI on
> this machine (`/opt/homebrew/bin/codex`) — its exact flags may still drift across Codex
> CLI versions, so confirm against `codex mcp add --help` if it's been a while.

### Claude Code CLI

Per the [MCP docs](https://code.claude.com/docs/en/mcp), a stdio server is added with `--`
before the command:

```bash
claude mcp add chroxy-agent-control -- node /absolute/path/to/chroxy/packages/server/src/cli.js agent-control --stdio
```

Read-only:

```bash
claude mcp add chroxy-agent-control -- node /absolute/path/to/chroxy/packages/server/src/cli.js agent-control --stdio --read-only
```

### Codex CLI

```bash
codex mcp add chroxy-agent-control -- node /absolute/path/to/chroxy/packages/server/src/cli.js agent-control --stdio
```

Read-only:

```bash
codex mcp add chroxy-agent-control -- node /absolute/path/to/chroxy/packages/server/src/cli.js agent-control --stdio --read-only
```

### Gemini CLI

Per the [MCP server docs](https://geminicli.com/docs/tools/mcp-server), add an entry to the
`mcpServers` object in your Gemini CLI settings:

```json
{
  "mcpServers": {
    "chroxy-agent-control": {
      "command": "node",
      "args": ["/absolute/path/to/chroxy/packages/server/src/cli.js", "agent-control", "--stdio"],
      "trust": false
    }
  }
}
```

Gemini CLI defaults new MCP servers to `trust: false`, meaning the CLI prompts for approval
before the first call to each tool. Leave it `false` until you've reviewed what the
mutation tools do; only set `trust: true` deliberately once you understand the implications
of letting Gemini answer permission prompts and send input unattended.

### Remote / tunnel example (token via environment, never in argv or committed config)

None of these examples put a literal token value in a command, in argv, or in a config file
on disk. A shell prefix like `FOO=bar claude mcp add ...` is a **one-shot** environment
variable for that single invocation only — it does **not** get saved into the host's stored
MCP config, so it is not a way to persist `CHROXY_AGENT_CONTROL_TOKEN` for a server the host
spawns later. Two approaches that actually persist it:

1. **Claude Code — `.mcp.json` environment-variable interpolation.** Per the
   [MCP docs](https://code.claude.com/docs/en/mcp#environment-variable-expansion-in-mcp-json),
   `.mcp.json`'s `env` block supports `${VAR}` interpolation, resolved from the environment
   the Claude Code process itself is running in — so the JSON file on disk never holds the
   literal token, only a reference to it:

   ```json
   {
     "mcpServers": {
       "chroxy-agent-control": {
         "command": "node",
         "args": ["/absolute/path/to/chroxy/packages/server/src/cli.js", "agent-control", "--stdio", "--url", "wss://your-tunnel-host"],
         "env": { "CHROXY_AGENT_CONTROL_TOKEN": "${CHROXY_AGENT_CONTROL_TOKEN}" }
       }
     }
   }
   ```

   For this to resolve, `CHROXY_AGENT_CONTROL_TOKEN` must already be set in Claude Code's
   OWN environment (your shell profile, a secrets manager injecting it before Claude Code
   starts, a launchd/systemd unit, …) — the interpolation only substitutes a variable that's
   already there, it does not itself fetch or store a secret.

2. **The host process itself already has the token in its environment**, and the MCP server
   simply inherits it as a normal child process would (no special config syntax needed) —
   this is how Codex CLI picks it up, and is equally valid for Claude Code/Gemini if you'd
   rather not rely on `.mcp.json` interpolation:

   ```bash
   # Start the host with CHROXY_AGENT_CONTROL_TOKEN supplied by your secrets manager.
   codex mcp add chroxy-agent-control -- node /absolute/path/to/chroxy/packages/server/src/cli.js agent-control --stdio --url wss://your-tunnel-host
   ```

For Gemini CLI, use the same environment inheritance approach and keep the token out of
the settings file:

```json
{
  "mcpServers": {
    "chroxy-agent-control": {
      "command": "node",
      "args": ["/absolute/path/to/chroxy/packages/server/src/cli.js", "agent-control", "--stdio", "--url", "wss://your-tunnel-host"],
      "trust": false
    }
  }
}
```

## Model truth

`chroxy_create_session`'s result and every `chroxy_list_sessions` row carry `modelStatus: {
requested, observed, unknown, mismatch }`. `observed` is read straight from the daemon
(`null` → `unknown: true`, never guessed or assumed to equal what was requested).
`chroxy_send_input` re-checks this **fresh** (not from a cache) for any session with a
recorded expectation and **refuses to send** when the status is `mismatch` or `unknown`,
returning `status: 'blocked'` instead — pass `acknowledgeModelMismatch: true` to send
anyway once a human/planner has consciously decided the mismatch is acceptable. This exists
because a daemon can silently fall back to a different model than requested (observed in
production: an explicit `claude-sonnet-5` create request booting Opus instead, with
`session_list` reporting `model: null`) — this adapter's whole point is to make that
observable and blocking by default, not to guess.

See [Running a backlog through agent-control](agent-control-backlog.md) for the dispatch
contract, proposed first-wave issues, and the durable coordination follow-ups.

## Known limitations

- **No `chroxy_get_history` tool.** `request_full_history` has no `requestId` correlation
  on the wire, so a caller-initiated full-history pull cannot be safely distinguished from
  the daemon's own connect-time replay burst without a protocol change. Evaluated and
  skipped for this foundation; `chroxy_get_events` with no `cursor` returns everything
  currently retained, which covers most practical needs.
- **`chroxy_respond_permission` can report `status: 'uncertain'` even on a successful
  send**, for legacy (non-SDK) daemon permission-resolution code paths that don't
  unconditionally broadcast a `permission_resolved` confirmation back to the resolving
  client. This is a real protocol gap this adapter is honest about, not a client bug —
  never retry automatically on `uncertain`.
- **One daemon per MCP-server process.** There is no multi-daemon fan-out; running against
  several daemons means running several `chroxy agent-control --stdio` processes.
- **Local-only by default**, by design (see Security model above).
- **In-memory state only.** Event log, model expectations, session ownership, and
  observed-permission tracking all live in the MCP-server process's memory and are lost if
  it restarts.

## Follow-ups worth filing

- A durable, `requestId`-correlated `request_full_history` (or an equivalent) would unblock
  a real `chroxy_get_history` tool — likely worth scoping against #7823 rather than as a
  standalone change, since both want a stable notion of "this planner's view of a session"
  across reconnects.
- The legacy permission-resolution broadcast gap (unconditional `permission_resolved` even
  on the non-SDK path) would remove the most common source of `uncertain` results from
  `chroxy_respond_permission`.
- **Fixed (#7973 finding, #7975):** `autoAllowPending()`'s bypass-mode sweep silently
  auto-allowed a pending codex `request_permissions` prompt — see "Bypass-mode auto-allow
  shares the same never-delegable set (#7975)" above for the fix.
