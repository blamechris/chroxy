# Agent commands

A person creates Watch sign-ins in an interactive terminal on the daemon's machine.
The server must require sign-in and have writable file-backed activity logging.
Creating sign-ins on Windows is unavailable.

```sh
chroxy agent grant --label codex --scope observe --cwd /absolute/project --days 1
chroxy agent grant --label reviewer --scope observe --session session-id
chroxy agent check --token-file /absolute/config/agents/codex.token
chroxy agent check --token-file /absolute/config/agents/codex.token --port 45678 --json
```

`grant` accepts up to 64 `--cwd` folders and 64 `--session` ids and requires at least one.
Each session id must name a current session. Folders, session ids and the Chroxy
configuration path must not contain control or invisible characters, or names that
start or end with a space. Such input is refused before confirmation and checked
again by the server. Non-English and emoji names work.
`--days` is an integer from 1 to 7 and defaults to 1. Only `--scope observe` is
available. It displays the real folder paths, sessions and end date, explains what
can be read and its same-user limit, and asks the person to type the label. There
is no `--yes` option. It prints the token file's path and a check command, never
the token. Success repeats the folders returned by the server. The server checks
folders independently and writes the token file. If a folder is no longer its
confirmed native real path, `FOLDER_CHANGED` asks you to run the command again.

The store reserves enough bytes for every sign-in to be revoked. `STORE_FULL`
means wait for old sign-ins to be cleaned up, or name fewer sessions or folders.
Cleanup runs at startup and once a minute. Expired records are kept until one day
after expiry; revoked records are kept until both expiry and one day after revocation.
If creation fails and its token file remains or cannot be checked, the command tells
you which file to delete. If the label still shows after a server restart, revoke it. A failed rollback write is retried
by upkeep. Revoke warns about a failed removal, but not a missing file or a newer
sign-in with the same label. Filesystem refusals include their code, such as `(EACCES)`.

`check` accepts only `--token-file`, optional `--port`, and optional `--json`.
It signs in using the supplied regular owner-only file and reports the agent's
level, folders, end date and visible sessions. It reads only address and process
metadata from connection discovery, selects no host token, and uses no credential
from the environment or keychain. Without recorded local port metadata, supply
`--port`; it does not guess a listener. Check exits nonzero if access cannot be
verified, including when the server runs without sign-in and limits do not apply.
A `--no-auth` server publishes no discovery record. Without a discoverable server,
`grant` and `check` say "No Chroxy server with sign-in was found. If one runs without
sign-in, agent limits do not apply there." With `check --port`, the server can
explicitly report "This server runs without sign-in. Agent limits do not apply here."
A cut session list is reported as `Visible sessions: 100 (more exist)` in text and
`truncated: true` in JSON. Text dates use local time with the zone; JSON uses ISO dates.

| Command | Result |
|---|---|
| `chroxy agent list [--json]` | Lists metadata and current state through local owner authority. |
| `chroxy agent log [label] [--limit 1-1000] [--json]` | Reads local activity with no daemon required. Defaults to 50 lines. |
| `chroxy agent revoke <label-or-principalId>` | Revokes the credential, closes its connections and removes only its matching token file. |
| `chroxy agent disable --all` or `--label <label>` | Turns off all agents or one label persistently and closes their connections. Keeps token files. |
| `chroxy agent enable --all` or `--label <label>` | Explicitly turns them on after recording the attempt. |

See [Give an agent read-only access](guides/agent-read-only-access.md) and the
[principal authority contract](security/agent-principals.md) for scope and refusals.
