# Give an agent read-only access

Watch lets an agent read the replies and tool results of sessions you choose.
Those results can include file contents. Give it the same care as sharing a
session transcript.

On the machine running Chroxy, open an interactive terminal and run:

```sh
chroxy agent grant --label codex --scope observe --cwd /absolute/project
```

Replace the folder with a real project folder. Repeat `--cwd` for more folders
or use `--session <id>` for particular sessions. The sign-in lasts one day by
default; `--days 1` through `--days 7` choose its lifetime. Review the displayed
folders, sessions and end date, then type the label to confirm. Control or invisible
characters in folders, session ids or the Chroxy configuration path are refused
before confirmation, and so are names that start or end with a space. Non-English
and emoji names are supported.

Chroxy prints a path such as `/absolute/config/agents/codex.token` and the check
command. Give the agent that file path. Keep the file owner-only (mode 0600).
Do not copy its contents into prompts, messages, command arguments or environment
variables. The agent checks its access with:

```sh
chroxy agent check --token-file /absolute/config/agents/codex.token
```

For an MCP client, use [`agent-control --stdio --principal --token-file <path>`](agent-control.md#watch-with-an-agents-own-sign-in).
That guide includes a client configuration example and the read-only tools.

Use `--json` for structured metadata and visible sessions. Watch can only read
sessions within the granted folders or ids, and only what was recorded after it
was created, or after agents were last turned back on. It cannot send messages, edit files, run
shells, answer permissions or create sessions. Work, Message and Decline are
unavailable. A new sign-in shows one notice to owner clients.

This limits an agent that follows the rules, and does not stop a program running
as this user. Such a program can read the host's own credentials. Containment
requires a separate user, container or sandbox that cannot read those credentials.

To stop access, run `chroxy agent revoke codex`. To pause all agent access, run
`chroxy agent disable --all`; only an explicit `chroxy agent enable --all` turns
it back on. Disabling keeps the token file; revoking removes it only if it still
belongs to that sign-in. A missing file or a newer sign-in with the same label
does not cause a removal warning. Expired or revoked tokens remain refused after restart.

If creation fails and says a token file remains or could not be checked, delete
`<label>.token` from the `agents` folder. If the label still shows in
`chroxy agent list` after a server restart, revoke it.

If check reports a refusal, inspect `chroxy agent list` and `chroxy agent log codex`
from the owner terminal. If sign-in is disabled on the server, check reports that
agent limits do not apply and exits with failure. Without `--port`, a server started
with `--no-auth` publishes no discovery record. The command then says, "No Chroxy
server with sign-in was found. If one runs without sign-in, agent limits do not apply
there." See the
[command reference](../agent-commands.md) for options.
