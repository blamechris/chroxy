# Agent commands

A person creates Watch sign-ins in an interactive terminal on the daemon's machine.
The server must require sign-in and have writable file-backed activity logging.
Creating sign-ins on Windows is unavailable.

```sh
chroxy agent grant --label codex --scope observe --cwd /absolute/project --days 7
chroxy agent grant --label reviewer --scope observe --session session-id
chroxy agent check --token-file /absolute/config/agents/codex.token
chroxy agent check --token-file /absolute/config/agents/codex.token --port 45678 --json
```

`grant` accepts repeated `--cwd` and `--session` options and requires at least one.
`--days` is an integer from 1 to 7 and defaults to 7. Only `--scope observe` is
available. It displays the real folder paths, sessions and end date, explains what
can be read and its same-user limit, and asks the person to type the label. There
is no `--yes` option. It prints the token file's path and a check command, never
the token. The server checks folders independently and writes the token file.

`check` accepts only `--token-file`, optional `--port`, and optional `--json`.
It signs in using the supplied regular owner-only file and reports the agent's
level, folders, end date and visible sessions. It reads only address and process
metadata from connection discovery, selects no host token, and uses no credential
from the environment or keychain. Without recorded local port metadata, supply
`--port`; it does not guess a listener. Check exits nonzero if access cannot be
verified, including when the server runs without sign-in and limits do not apply.

| Command | Result |
|---|---|
| `chroxy agent list [--json]` | Lists metadata and current state through local owner authority. |
| `chroxy agent log [label] [--limit 1-1000] [--json]` | Reads local activity with no daemon required. Defaults to 50 lines. |
| `chroxy agent revoke <label-or-principalId>` | Revokes the credential, closes its connections and removes only its matching token file. |
| `chroxy agent disable --all` or `--label <label>` | Turns off all agents or one label persistently and closes their connections. Keeps token files. |
| `chroxy agent enable --all` or `--label <label>` | Explicitly turns them on after recording the attempt. |

See [Give an agent read-only access](guides/agent-read-only-access.md) and the
[principal authority contract](security/agent-principals.md) for scope and refusals.
