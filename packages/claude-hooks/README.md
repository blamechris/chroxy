# @chroxy/claude-hooks

Stateless Claude Code hook emitters for chroxy's event ingest (`POST /api/events`, #5413 Phase 4).

Each registered hook reads its stdin payload, builds the normalized envelope
`{ source, project, sessionId?, type, data, ts }` (validated server-side against
`IngestEventSchema` in `@chroxy/protocol`), POSTs it to the local chroxy daemon with the
ingest secret as a bearer token, and exits 0 — always. Fail-fast and fail-silent: if the
daemon is down the hook is a sub-100ms no-op. No state, no spool, no fallback path.

## Install

```bash
node packages/claude-hooks/bin/chroxy-hooks.js install
```

Registers `SessionStart`, `SessionEnd`, `SubagentStart`, `SubagentStop`, `Notification`
(`idle_prompt` + `permission_prompt` matchers), `PostToolUse`, `UserPromptSubmit`, and
`Stop` hooks in `~/.claude/settings.json`. The registered command embeds the absolute node
binary and script path, so hooks don't depend on the hook environment's PATH and skip npx
resolution. On Homebrew the versioned `Cellar` node path (deleted by `brew upgrade`) is replaced by the stable `<prefix>/opt/<formula>/bin/node` link when it points at the same binary; set `CHROXY_HOOKS_NODE` to embed a specific node path as-is.

- **Idempotent** — safe to re-run; converges to exactly one entry per event and migrates
  entries from a previous checkout path.
- **Surgical** — never touches hooks it didn't add; an unparseable `settings.json` aborts
  the install instead of being overwritten.

```bash
node packages/claude-hooks/bin/chroxy-hooks.js uninstall   # removes ONLY chroxy-hooks entries
```

### Codex (`--codex`)

Codex CLI/desktop (0.163+) has a stable hooks feature with Claude-compatible config. The
same installer writes it:

```bash
node packages/claude-hooks/bin/chroxy-hooks.js install --codex     # $CODEX_HOME/hooks.json (default ~/.codex/hooks.json)
node packages/claude-hooks/bin/chroxy-hooks.js uninstall --codex
```

Registers `SessionStart`, `SessionEnd`, `UserPromptSubmit`, `Stop`, `PermissionRequest`,
`PostToolUse`, `SubagentStart`, `SubagentStop` and `Interrupt`, each running
`emit <type> --source codex-hooks` (envelope `source: "codex-hooks"`). Handlers are
`async: true` with a 5 s timeout (`Interrupt`: 3 s, the most Codex allows it), so they
cannot block or decide anything; `SessionEnd` (which Codex runs synchronously) gets a 2 s
timeout.

**Trust step (required).** Codex only runs hooks you have trusted. After installing, open
**Settings > Hooks** in the Codex desktop app (CLI: `/hooks`) and trust the chroxy-hooks
entries. This package never writes trust state or touches `config.toml`.

Mapping: `PermissionRequest` becomes a `notification` with
`notificationType: "permission_prompt"` and `tool` (the tool NAME only); `Interrupt`
becomes `stop`; the rest map as Claude's do.

**Uninstall / byte identity.** `uninstall` (and `uninstall --codex`) removes only our own
entries and drops the event arrays and `hooks` key that removal emptied. Install then
uninstall of a file formatted as `JSON.stringify(x, null, 2) + '\n'` restores it
byte-for-byte, including other hooks on the same events. If nothing is left (`{}`), the
file is deleted: statelessly we cannot tell "install created it" from "it held nothing
else", and an empty file is inert either way. A symlinked file is rewritten as `{}`
instead of deleted. A file with nothing of ours in it is never rewritten. (Edges: a pre-existing `{}` or `{"hooks":{}}` file ends up deleted after install then uninstall, not restored; an
original `"hooks": {}` or `[]` event array that held only our entry is not restored.)

### Indy startup notices for Codex (`--codex-indy`)

On macOS or Linux, opt in to a user-wide Codex startup reader for the Chroxy
session signal mailbox. Run these commands with Node 22 or later.

```bash
node packages/claude-hooks/bin/chroxy-hooks.js install --codex-indy
node packages/claude-hooks/bin/chroxy-hooks.js uninstall --codex-indy
```

Install appends one background `SessionStart` group for fresh starts to
`$CODEX_HOME/hooks.json` (default `~/.codex/hooks.json`). It preserves the
existing hook entries and stores a private byte-for-byte backup of the original
file beside it. Review and trust the new hook using **Settings > Hooks** or
`/hooks`. The registered command uses a copy of the reader in the Codex
configuration directory, so it survives moving or removing this checkout.

The default mailbox is `~/.chroxy/session-signals/codex-indy`. For a custom
relay mailbox, set `CHROXY_INDY_MAILBOX_DIR` to its absolute path when
installing. If set, `CHROXY_CONFIG_DIR` supplies the Chroxy directory for the
default mailbox. Every startup using the same mailbox shares its on-disk claims.
The reader shows at most eight notices per startup with the project, session
name, state and time. It skips notices older than 24 hours. A notice is claimed
before it is shown, so it stays claimed if the Codex session exits before the
UI displays it. Uninstall removes the reader's hook entry and keeps the backup,
copied reader, mailbox contents and claims.

### What each target sends, and never sends

Sent: the event type, `cwd`, session id, derived project name, the tool name
(`PostToolUse`, Codex `PermissionRequest`), Claude `Notification` message/title/type, the
`SessionStart` source and `SessionEnd` reason, `data.worktree` (see below).

Never sent, by either target: prompt text, `tool_input`, `last_assistant_message`,
`transcript_path`, model output of any kind. Tests plant secret-looking values in those
fields and assert they never appear in the POST body. `emit` never writes to stdout (a
JSON on stdout from a Codex `PermissionRequest` hook could be read as a decision), never
returns a decision, and always exits 0.

## Configuration

Everything resolves automatically from the chroxy daemon's config; env vars override:

| Env var | Default |
|---|---|
| `CHROXY_CONFIG_DIR` | `~/.chroxy` — the daemon's config/state root. **The three defaults below marked `<configDir>` derive from this**, so relocating the root moves them too; it must be absolute or it is ignored ([CONFIG.md](../server/CONFIG.md#the-config-root-chroxy_config_dir)) |
| `CHROXY_INGEST_URL` | `http://127.0.0.1:<port>/api/events` (`port` from `<configDir>/config.json`, else 8765) |
| `CHROXY_INGEST_SECRET` | contents of `<configDir>/ingest-secret` (provisioned by the daemon at startup) |
| `CHROXY_HOOKS_CHROXY_WORKTREES_ROOT` | `<configDir>/worktrees` (chroxy session-worktree root; test-surface override) |
| `CHROXY_HOOKS_SETTINGS_PATH` | `~/.claude/settings.json` (install/uninstall target — Claude Code's own root, **not** chroxy's, and unaffected by `CHROXY_CONFIG_DIR`) |
| `CHROXY_HOOKS_CODEX_PATH` | `$CODEX_HOME/hooks.json`, else `~/.codex/hooks.json` (`install --codex` / `uninstall --codex` target) |
| `CHROXY_HOOKS_DEBUG=1` | stderr diagnostics from `emit` (silent otherwise) |
| `CHROXY_HOOKS_SKIP_CWD_FILTER=1` | bypass the non-project cwd filter (tests/debugging) |

The emitters must agree with the daemon on where that root is: a hook that resolved
`$HOME/.chroxy/worktrees` while the daemon used a relocated root would stop recognising a
chroxy session worktree and mint a Discord embed named after its opaque hex id instead of
suppressing it (the #5464 regression — see the `#7052` note in
[`protocol/src/project.ts`](../protocol/src/project.ts)). This package is deliberately
zero-runtime-dependency and so cannot import the server's `configPath()`; it carries one
reviewed copy of the same `||` fallback, and `packages/server/scripts/lint-config-dir.mjs`
now scans this tree so a **second** copy is caught (#7239).

`project` is derived hook-side (worktree-parent remap for `.claude/worktrees/*` checkouts
and for chroxy session worktrees under `<configDir>/worktrees/<id>` — parsed back to the
parent repo via the worktree `.git` file's `gitdir:` since the id basename is opaque —
then cwd → nearest `.git`, then `$CLAUDE_PROJECT_DIR`) and sent explicitly; the server's
cwd derivation is fallback only.

Non-project sessions are filtered hook-side (#5439, #5464): temp-dir (`/tmp`, `/var/tmp`)
and home-root cwds emit nothing. Worktree cwds (`<repo>/.claude/worktrees/<name>` and chroxy
session worktrees) are NOT dropped (#9529): the Claude Code desktop app runs whole
sessions there. Every event is sent, attributed to the parent project, with
`data.worktree = true` so the server can keep it registry-only and leave the per-project
Discord embed alone (subagent events carry the flag too). The `Notification` emitter forwards `notification_type`
(`idle_prompt` / `permission_prompt`) so the server can distinguish "ready for input"
from "needs approval".

Subagent counting is server-side: the daemon aggregates `subagent_start` / `subagent_stop`
per (source, sessionId) and surfaces active counts in notification text — emitters carry
no state.

Turn edges (#5541): `UserPromptSubmit` emits `user_prompt_submit` (authoritative turn
start) and `Stop` emits `stop` (authoritative turn end). The server uses these to flip the
embed online while subagents run and to ping "Ready for input" the moment a turn ends. The
`user_prompt_submit` data bag carries the `cwd` ONLY — the raw prompt text is NEVER
forwarded (privacy).

## Tests

```bash
cd packages/claude-hooks && npm test
```

Tests run under a sandboxed temp HOME and env-injected paths — they never read or write
the real `~/.chroxy` or `~/.claude`.
