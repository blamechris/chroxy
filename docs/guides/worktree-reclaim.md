# Remove a kept session worktree

Closing a session keeps its worktree folder. Reclaim is a manual owner command;
there is no scheduled removal. On Windows the list works, but inspecting and
removing a folder are refused: Chroxy has no way there to check that no process
uses it.

```sh
chroxy worktree reclaim
chroxy worktree reclaim <id-from-the-list>
```

The first command asks the running local server for its list. Each row shows the
session folder id, disk size in KiB, folder modification time and whether Chroxy
uses it. Other safety evidence says `Not checked yet`: listing runs no Git,
`lsof` or unsaved-work scan and issues no removal receipt. Sizes use async `du`,
with at most three probes at a time. An unavailable size or time says `unknown`.
Modification time is the directory's filesystem mtime, not last session use or
the newest nested file's mtime. `--json` lists the same evidence without a prompt.
Leftover `.removing-<id>` folders appear as interrupted removals with their exact
paths. This command never inspects or deletes those names; recover them manually.

The second command inspects only that id, shows its evidence, and asks
`Remove <id>? [y/N]`. Only `y` or `yes` removes it. Enter, EOF or any other answer
keeps it. A terminal is required. There is no `--yes`, path argument or remove-all
operation; choose one id per command.

Ignored files expand the confirmation to name their removal. Before the question,
the command lists every ignored root entry (for example `node_modules/` or `.env`)
and its size. Removing a directory also removes its contents. A failed size probe
says `unknown`; it never substitutes zero. A recursive hash binds the receipt to
every ignored entry's relative path, type, size, mtime, ctime and inode, including
entries deep inside ignored directories. In-place edits invalidate the receipt.
This is metadata evidence, not a file-content hash or an OS transaction.

All repository branches are kept. The command checks this worktree's HEAD and
both the old and new commit ids in each HEAD reflog entry against **every branch,
tag and remote**.
It shows commits that will lose their last reference, with their true total and
up to 100 commit ids. The confirmation question names those ids and the total,
and explicitly asks to discard their last references and the private Git history.
When more than 100 exist, the question says the remaining commits are not shown.
Objects may remain temporarily in the shared repository, but do not rely on
recovery after garbage collection. Preserve wanted commits on a branch first.

The server keeps a folder if any of these checks cannot establish safety:

- A live, starting or closing session, failed restore, external session, active
  orchestration run or scheduled task targets the folder or a descendant. Disabled
  schedules count too; unreadable scheduled-task records keep the folder.
- A pending or existing environment mount overlaps the folder in either direction,
  including stopped environments and mounts of an ancestor directory.
- Git registration, the repository, folder or ancestor directories cannot be
  verified, or they are links. Cwd comparisons resolve links and `link/..` as the
  OS does, resolve existing ancestors of missing descendants, and use native
  realpath for case aliases on macOS.
- Another registered worktree is inside the folder, even if locked. A recursive
  async walk of **all** directories, including ignored directories, refuses nested
  `.git` directories, pointers or links, and bare-repository shapes (`HEAD` and
  `objects`). It does not enter symbolic links. An unreadable entry refuses.
- The worktree's private Git directory contains `modules/` (including a
  deinitialised submodule), a paused rebase/am, sequencer, merge, cherry-pick,
  revert, bisect or autostash state, or any `refs/worktree`, `refs/bisect` or
  `refs/rewritten` ref. Unreadable private history refuses.
- The strict scan finds modified or untracked files, assume-unchanged/skip-worktree
  index entries, populated submodules or unreadable state. Ignored content and
  commits losing their last reference require their respective confirmations.
- `lsof` finds a process with a cwd or open file inside, is missing, times out,
  warns or gives an unverifiable result. Install `lsof` through your system
  administrator if unavailable. On Linux, unrelated FUSE or mount warnings can
  prevent reclaim: no warning is silently ignored. Host `lsof` cannot establish
  what containers or processes hidden by permissions/namespaces are using.

Orchestration records are checked only when its manager is enabled and loaded;
saved orchestration runs are not read when orchestration is switched off.
Environment records are checked only when its manager is enabled and loaded;
switched-off environments' saved mounts are not read. Scheduled tasks use the
session manager's loaded store, including when scheduled execution is disabled.
Reclaim does not independently scan saved feature stores on disk. Enable the
relevant features or inspect those records yourself before reclaiming.

The server reserves the folder before waiting for the session mutation lock
used by restore and close, and holds it through inspection, removal and failure
reporting. Session creation and restore refuse reserved paths and aliases;
environment creation refuses mounts overlapping them in either direction.
Orchestration creation also respects reservations. Only one inspect or remove
runs at a time. Every safety check, recursive evidence and private Git history is
repeated before removal. Changed evidence requires a fresh inspection.

After the final check, Git first moves the folder to the sibling
`.removing-<id>` in the same base, then runs plain `git worktree remove` on that
renamed path. There is **no force retry** and no recursive filesystem fallback.
The hardened runner rechecks authorization immediately before starting each move
or remove process, after its async config reads. An old remover surviving a server
crash can only touch the renamed folder, not a session's original id path after
restart. Sessions and restores cannot enter leftover interrupted-removal folders;
GC keeps their registrations, and the retention report lists them separately.

A normal Git refusal moves the folder back only after verifying its surviving
identity, strict state, ignored inventory and private Git history match. A killed
process, partial deletion or uncertain result leaves the renamed path in place.
The reply reports the **exact path**, folder state, registration state and marker
state. The retention marker is removed only after successful removal. A
successful reply says: `Folder removed. Branches kept; this folder's private Git
history is gone.` A disconnected client does not cancel removal.

## Recover an interrupted removal

1. Read the reported `.removing-<id>` path. Stop using the folder and establish
   that the old Git removal process has exited before changing anything. If you
   cannot establish that, keep it untouched.
2. Copy any wanted files somewhere safe outside the worktrees base. Inspect the
   repository's `git worktree list --porcelain`, the renamed folder's `git status`
   and its private Git state. Do not assume a partial deletion is disposable.
3. If the folder is intact and registered, and the original `<id>` path is absent,
   use `git -C /path/to/repo worktree move /base/.removing-<id> /base/<id>`.
   Substitute the actual paths. Then inspect the id again through reclaim.
   If Git says the renamed folder is not a working tree, the move was cut short.
   Run `git -C /path/to/repo worktree repair /base/.removing-<id>` first, then
   the move.
4. If it is partially deleted, recover wanted files and commits first. If you have
   verified nothing remains to save and the old remover has exited, run plain
   `git -C /path/to/repo worktree remove /base/.removing-<id>`. A refusal means
   keep it and investigate. Never add `--force` merely to make reclaim finish.
   Git always refuses when tracked files are already missing, and cannot use the
   folder at all once its `.git` file is gone. In both cases, once everything you
   want is copied out, delete that exact `.removing-<id>` folder by hand. If it is
   still registered, run `git -C /path/to/repo worktree remove <registered path>`.
   Do not use `git worktree prune`: it also drops every other worktree whose
   folder is missing at that moment, with its private history.
5. If Git registration or the folder is missing, inspect and back up the surviving
   state before using Git's manual repair/prune tools. Reclaim does not repair it.
   Remove the old `.keep-<id>` marker manually only after verifying the removal is
   complete and the marker does not belong to a newly created session folder.

The CLI uses the verified local connection record and primary bearer token. A
stopped/unreachable server refuses; pairing-bound and agent credentials cannot
list, inspect or remove. Authentication-disabled servers cannot reclaim.
`chroxy worktree gc --sessions` remains an offline, read-only retention report;
it does not establish that any folder is safe to remove.

## HTTP contract

`POST /api/worktrees/reclaim` is primary-token only, with a 4096-byte JSON body
limit. The bearer is checked after the body, after lock acquisition, during
inspection and immediately before each destructive Git process starts.

- `{ "action": "list" }` returns `{ rows }`. Each normal row has `id`, `sizeKib`,
  `modifiedAt`, `blocker` and `check: "Not checked yet"`. Interrupted rows also
  carry `path` and a manual-recovery blocker. A linked root returns
  `{ rows: [], message: "The worktrees folder is a link; not listed." }`.
- `{ "action": "inspect", "id": "<id>" }` returns `{ row, receipt }` for one
  hex session-folder id. The row adds `ignored` (`{ name, sizeKib }[]`),
  `ignoredHash`, `lastReferenceCommits` (up to 100 ids),
  `lastReferenceCommitTotal`, `historyHash` and a `blocker`. Verified rows also
  carry `repo` and `identity`.
- `{ "action": "remove", "id": "<id>", "receipt": "<receipt>",
  "confirmed": true, "confirmIgnored": true, "confirmHistory": true }` requests
  removal. `confirmIgnored` is required for displayed ignored content;
  `confirmHistory` is required for commits losing their last reference.
  Unknown fields and paths are refused. Receipts expire after five minutes, are
  bounded to sixteen per server, and bind the id to the inspected evidence.
  Changed evidence requires another inspect and confirmation.
- Success returns `{ ok: true, message }`. Partial/failed removal returns
  `{ ok: false, message }` with HTTP 200 so the resulting state can be read.
  Refused preconditions return HTTP 409 with `{ error }`; authentication fails 403.

## Limits

Reclaim uses async subprocesses with a 4 MiB output cap and SIGKILL deadlines:
30 seconds for Git, `du` and `lsof` checks; 30 minutes for removal. The hardened
runner's async config reads each have a 5-second, 16 MiB cap. The recursive walk
streams directory reads, yields to the event loop at least every 128 entries and
allows one million entries and 60 seconds per walk. A directory is sorted within
that entry budget for deterministic evidence. Budget exhaustion or unreadable
metadata keeps the folder. Private HEAD reflogs exceeding 10,000 entries refuse,
and so does a folder with no HEAD reflog file (reflogs turned
off, or refs stored outside the repository) and any reftable repository, because
its private commits could not be shown;
commit counts are exact within Git's command limits, with display capped at 100.
Filesystem calls that have not returned are subject to the underlying OS; the
walk checks its deadline between asynchronous operations. Small registration and
synchronous lifecycle-admission metadata checks remain synchronous.

The CLI uses a 60-second list deadline and five minutes for each inspect/remove
request. These client deadlines do not cancel the server operation. A lost or
timed-out removal reply says `Folder state is unknown. List it again.` List
again and follow the interrupted-removal recovery steps if applicable.

Git, metadata inventories and `lsof` are separate snapshots. They cannot lock out
arbitrary external writers or detect a process opening a file after the last
probe. These checks narrow the race and refuse uncertain evidence; they are not
an OS-wide filesystem transaction. Large or slow folders can exceed a client
deadline despite bounded individual commands.
