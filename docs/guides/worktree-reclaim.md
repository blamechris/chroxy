# Remove a kept session worktree

Closing a session keeps its worktree folder. Reclaim is a manual owner command;
there is no scheduled removal.

```sh
chroxy worktree reclaim
chroxy worktree reclaim <id-from-the-list>
```

The first command asks the running local server for its list. Each row shows the
session folder id, disk size in KiB, folder modification time and whether Chroxy
uses it. Other safety evidence says `Not checked yet`: listing runs no Git,
`lsof` or unsaved-work scan and issues no removal receipt. Sizes use async `du`,
with at most three probes at a time within a listing. Unavailable sizes or times
say `unknown`. Modification time
is the directory's filesystem mtime, not last session use or the newest nested
file's mtime. `--json` lists the same evidence without an interactive prompt.

The second command inspects only that id, shows its full evidence, and asks
`Remove <id>? [y/N]`. Only `y` or `yes` removes it. Enter, EOF or any other answer
keeps it. A terminal is required for removal. There is no `--yes`, path argument
or remove-all operation; choose one id per command.

Ignored files need the same explicit folder confirmation, with an expanded
prompt: `Remove <id> and its ignored entries? [y/N]`. Before that question the
command lists every ignored root entry (for example `node_modules/` or `.env`)
and its size. Removing a directory also removes its contents. A failed size
probe says `unknown`; it never substitutes zero. Local-only commits are those
reachable from this folder's HEAD and absent from every remote-tracking ref and
tag. One Git log call returns at most 101 ids; the first 100 are displayed and
`Local-only commits: first 100 shown (more exist). Branches kept.` marks truncation.
One further call finds local branches containing HEAD, displayed beside those
commits. Other branches' commits are not scanned. All branches stay.

The server refuses folders referenced by live, starting or closing sessions,
failed restores or active orchestration runs. It verifies the registered
repository, folder and ancestor directories, and refuses links. It uses `lsof`
to check for processes with a cwd or open file inside; missing `lsof`, timeout,
warnings or an unverifiable result keep the folder. Install `lsof` through your
system administrator if it is unavailable.

The existing strict unsaved-work scan blocks modified or untracked files,
assume-unchanged/skip-worktree index entries, populated submodules, detached
commits with no branch/tag/remote, and unreadable state. Only ignored entries
can be confirmed. Other findings cannot be overridden.

The server reserves the folder before waiting for the session mutation lock
used by restore and close, and holds the reservation through every async check,
removal and failure-state probe. Creation (including restore, aliases, nested
paths and environment host mounts) refuses a reserved reclaim folder.
Orchestration creation does too. Existing orchestration references and pending
or existing environment mounts, including stopped environments, keep a folder.
Only one inspect or remove runs at a time; another receives
`Another worktree check or removal is running. Try again later.` It checks
processes and strict state again immediately before removal. Git removal is
non-forced first; a forced retry is permitted only for confirmed ignored-only
content after another complete check. There is no recursive filesystem fallback
and no branch deletion. The retention marker is removed only after the folder is
confirmed absent. A failed removal reports folder, registration and marker state
separately; inspect that state before trying again. A disconnected client does
not cancel a removal: the server finishes and releases the reservation even
when it can no longer send a reply.

The CLI uses the existing verified local connection record and primary bearer
token. A stopped/unreachable server refuses; pairing-bound and agent credentials
cannot list, inspect or remove. Authentication-disabled servers cannot reclaim. A lost
reply after a removal request means the outcome is unknown: list again.

`chroxy worktree gc --sessions` remains the offline, read-only marker report from
#10419. It does not establish that a folder is safe to remove.

## HTTP contract

`POST /api/worktrees/reclaim` is primary-token only, with a 4096-byte JSON body
limit. The bearer is checked after the body arrives, and again after lock acquisition
for inspect and remove.
There are no WebSocket messages or shared protocol schema changes.

- `{ "action": "list" }` returns `{ rows }`. Each row has `id`, `sizeKib`,
  `modifiedAt`, `blocker` and `check: "Not checked yet"`. A linked root returns
  `{ rows: [], message: "The worktrees folder is a link; not listed." }`.
- `{ "action": "inspect", "id": "<id>" }` returns `{ row, receipt }` for ONE
  hex session-folder id under the server's worktrees root. The row adds
  `ignored` (`{ name, sizeKib }[]`), `localOnlyCommits` (`{ commit, branches }[]`),
  `localOnlyCommitsTruncated`, and a full safety `blocker` (string or null).
  Verified rows also carry `repo` and `identity`.
- `{ "action": "remove", "id": "<inspected-id>", "receipt": "<receipt>",
  "confirmed": true, "confirmIgnored": true }` requests one removal.
  `confirmIgnored` is required only when ignored content was displayed.
  Unknown fields, including paths, are refused. Receipts expire after five
  minutes, are bounded to sixteen inspections per server, and bind only the
  inspected id to its displayed evidence. Lists cannot authorize removal.
  Changed evidence requires another inspect and confirmation:
  `Folder changed. Inspect it again.` A missing, expired or different-id receipt
  receives `Choose an id from a fresh inspection.`
- Success is `{ "ok": true, "message": "Folder removed. Branches kept." }`.
  A partial/failed removal returns `{ ok: false, message }` with HTTP 200, since
  the request ran and its resulting filesystem state must be read. Refused
  preconditions return HTTP 409 with `{ error }`. Authentication failure is 403.

## Limits

All reclaim `du`, `lsof` and Git subprocesses (including the strict scan and
`git worktree remove`) use async `execFile` with a 4 MiB output cap and SIGKILL
at the deadline. Checks get 30 seconds. Removal gets 30 minutes, because stopping
it partway would leave a half-deleted folder. The hardened Git runner also
performs bounded async config reads (5 seconds and 16 MiB per read). An unreadable
safety probe keeps the folder; a size failure displays `unknown`. A timed-out
Git removal is never retried with force. Small filesystem metadata checks and
the strict scan's submodule-directory reads remain synchronous.

The CLI keeps the 10-second list timeout and uses five minutes for each inspect
and removal request. It prints `Checking this folder can take a while.` before
inspect and `Removing this folder can take a while.` before remove. These are
client deadlines, not a cancellation of the server operation. A lost or timed-out
remove reply says `Chroxy server could not answer. Folder state is unknown. List
it again.` List again, then inspect the chosen id before retrying.

The reservation and session lock coordinate lifecycle operations in this server.
Git and `lsof` are separate snapshots; they cannot lock out arbitrary external
writers or detect an external process that opens a file after the final probe.
The checks narrow that race and refuse uncertain evidence; they are not an
OS-wide filesystem transaction. Large folders, many ignored roots or slow
filesystems can exceed a client deadline despite bounded individual commands.
