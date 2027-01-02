# Daemon auto-deploy (idle-only)

`scripts/deploy-daemon.mjs` keeps a long-running Chroxy daemon on the latest `main` without ever restarting it while there is work to lose. It is for the setup where one machine runs the daemon from a dedicated checkout under launchd (`KeepAlive=true`, `node packages/server/src/cli.js start --no-supervisor`) and you want that daemon to follow `main` on its own (#8324).

This guide is documentation only. The repository does not install the launchd agent for you; you opt in by creating the plist below.

## Supervised `chroxy deploy`

`chroxy deploy` uses the supervisor's SIGUSR2 drain-and-restart path, separately
from the auto-deploy script below. Each accepted runtime preflight starts a fresh
validation attempt. Only crashes of children started for that attempt count
toward its three-failure rollback threshold. Retiring a child deliberately does
not count. Validation ends once a replacement stays up for 60 seconds after
reporting ready; time spent waiting to become ready does not consume that period.
A refused preflight preserves the earlier attempt.

Just before requesting a restart, deploy asks the running server for its commit
and start time. A version that has run for at least 60 seconds is tagged and recorded
as known good, even when redeploying that same version. If it cannot be recorded,
deploy says why, keeps an existing valid record and names the version a rollback
would try, or says that there is none. The supervisor still checks that version
before using it. Rollback never checks out the commit already at HEAD. With no
earlier working version, Chroxy keeps trying to start the new one up to its
ordinary restart limit; deploy a fixed version if it doesn't recover.

The supervisor refuses rollback when Git cannot establish compatibility, or when
the target's tracked `packages/server/state-lock-protocol` value differs from one
seen at supervisor startup, a child fork, or any accepted deploy. A commit without that file
imposes no protocol requirement. A failed HEAD read disables rollback, with a
warning if `chroxy deploy` has been used here. It is retried once when that child reports ready; the first child's
ready also retries a failed startup read. A successful retry restores rollback
only for those captures. A later child's successful read cannot clear an older
unrecovered capture: check git in the checkout, then restart Chroxy or deploy a
fixed version. An incompatible target requires deploying a fixed version instead.
Each git read the supervisor makes here has a 5-second timeout; the rollback's
checkout has none, so it is never cut off halfway. Its four
config reads each have their existing 5-second limit, so one read can
take up to 25 seconds (20 seconds for config, then 5 for the command). A rollback
can make several reads, depending on the number of tags and remembered commits.
Once the deployed tree includes the file,
`chroxy deploy` requires `supervisorRollbackFloor: 1` and the supervisor's PID in
`connection.json` before tagging or signalling. An older supervisor needs a full
stop and start first.

Before readiness, unsignalled child exits 75 (folder already in use), 78 (locking
unsupported), and 74 (lock-file error) stop the tunnel and supervisor without
retrying or rolling back. These codes after readiness, signalled exits, and code
70 (lock lost) follow the ordinary crash path. An installed service can be stopped
through `chroxy service stop` even before it publishes discovery files. Refs #10318.

## What it does, and does not do

Every tick compares what **is** with what **should be**. It retains a restart attempt and a protocol floor across interruptions; neither a receipt nor an old owner answering can certify the replacement.

Desired state: **the daemon runs `desired`, the checkout `HEAD` is `desired`, and the dashboard build is from `desired`.**

- *What the daemon runs* is read from the daemon itself: `GET /api/daemon/idle` returns the `commit` the process started from. It is never inferred from a pid or from a record of what the script did.
- *What the build is from* is `<configDir>/deploy-build.json` (`{ sha, lockHash }`, the "build stamp"). It is written only after a successful build and deleted, before anything else happens, whenever the tree or build is about to change. `lockHash` is the sha256 of every `package-lock.json` in the working tree (root and `packages/*`, sorted by path). `npm ci` runs only when the stamp is missing or its `lockHash` differs from the tree's.
- *`desired`* is selected after resolving any saved attempt (see below), then, in order: the **owed rollback** if there is one (`rollbackTo` in `deploy-state.json`); otherwise the tip of the remote branch, except a tip that already failed (`failedTarget`), which is skipped (the daemon's own commit is `desired`) until `main` moves or you pass `--retry`.

### Each tick

1. **Lock.** The script takes a kernel-held TCP port, `127.0.0.1:<--lock-port>` (default 47651), for the whole run. The kernel gives it to exactly one process and takes it back when that process exits, so there is nothing to go stale and no reclaim protocol. If the port is taken the run prints `another deploy is running (or port N is in use)`, exits 0 with outcome `locked`, and touches no state, stamp or log. Leftover `deploy.lock`, `deploy.lock.reclaim` and `deploy-pending-restart.json` files from earlier designs are deleted. `deploy-state.json` is read and written only while the lock is held.
2. **Checkout.** It must be a clean git tree on the followed branch (otherwise `refused`, exit 1, nothing touched). `git fetch` then runs with `GIT_TERMINAL_PROMPT=0`, so an unattended fetch fails instead of waiting for a credential.
3. **Probe and resolve a saved attempt.** Before selecting an owed rollback, a saved attempt is either verified through the settle check, deferred for a live contended waiter, or dropped so the ordinary owed rollback can proceed subject to the floor. It asks the daemon (below) whether it is idle and which commit it runs, and classifies the answer as one of four kinds: **idle**, **busy**, **down** (nothing is listening: the daemon's port **refused** a connection; `connection.json` is not proof, so when it is missing, unreadable or names a dead pid the script checks `GET /health` on the port (`--port`, else the port in `connection.json`, else 8765), and only a refused connection is down while any answer, a timeout or a reset is unknown) or **unknown** (something may be listening but cannot answer: a 404 from a daemon that predates the route, any other non-200, a timeout, a connection reset, an unreadable body, or a port that answers while `connection.json` is missing or stale). A daemon that is reachable but reports **no commit** cannot be certified either. Busy and unknown defer without changing the tree or daemon; down proceeds only for owed rollback or recovery. A reachable daemon without a commit also defers. `--force` is how you bootstrap past this (see below).
4. **Nothing to do.** If the daemon runs `desired`, `HEAD` is `desired` and the stamp is `desired`, the run prints one console line, writes nothing to `deploy.log`, forgets the last logged condition (so a later repeat of an earlier failure is news again), and exits 0.
5. **Busy gate, before any mutation.** If the daemon is busy and there is work to do, the run defers (exit 0) and touches nothing: not the tree, not the build, not the daemon. This applies to forward deploys, repairs and owed rollbacks alike, and **`unknown` is treated exactly like busy**: a daemon whose probe times out or answers 500 may well be mid-turn. An owed rollback against a daemon that is **down** may proceed, subject to the floor. A forward recovery after `rollback-refused`, `restore-refused`, or a build interrupted with saved witnesses may also proceed while the daemon is down and no live contended waiter exists; busy and unknown still defer. (A hung daemon, whose pid is alive but whose probe times out, therefore never gets a rollback restart by itself; restart it by hand or use `--force`.) The other exception is an owed rollback against a daemon that answers 404 or reports no commit: it cannot be certified, so the tree is restored, `rollbackTo` is **cleared** (which is what stops it looping), nothing is signalled, and the log line says to restart the daemon by hand or run once with `--force`. This is **not** reported as a success: outcome `rollback-manual-restart`, exit 1, and `last-deploy.json` records that result.
6. **Repair.** If the daemon already runs `desired` but `HEAD` or the stamp differ, the tree is converged to `desired` with no restart (`repaired checkout to <sha> (no restart needed)`). This is also how a build that was interrupted, or a rollback whose tree step failed, is finished.
7. **Converge the tree** (one shared procedure for forward deploys and rollbacks): delete the stamp (mandatory); move `HEAD` to `desired` with `merge --ff-only` when `desired` descends from `HEAD`, or `reset --hard` when it is an ancestor; refuse otherwise. A forward deploy never resets away local commits, so a checkout that is ahead or diverged is refused. Then `npm ci` if the lock hashes differ, build the dashboard, write the stamp.
   - **Forward build failure:** the target becomes the `failedTarget` (mandatory write), then, unless this is recovery with no safe earlier build, the tree is converged back to what the daemon runs, with no restart (exit 1, `rolled-back (build failed: ...)`). If that fails too, `rollbackTo` is set so the next tick keeps trying.
8. **Busy re-check.** The build took time, so the daemon is **always** probed again. If it is now busy or unknown (or, for a forward deploy without recovery permission, down), a forward deploy with a safe earlier build converges the tree back to what the daemon runs and defers (`deferred after build: ...`, exit 0, not a failed target). A rollback defers and stays owed. Only a rollback or an explicitly permitted forward recovery that finds the daemon still **down** goes ahead without an idle verdict: a daemon that was down at the start of the tick may have been relaunched by launchd, and be busy, by the time the build finishes.
9. **Restart.** For an ordinary forward deploy, `rollbackTo` and `attempt: { id, target, previous, signalledAt, protocols }` are written in the same mandatory atomic write **before** the signal. `id` is random per restart; `target` is fixed for that attempt even if the remote tip later changes. A failed signal that restores the tree clears the attempt and debt together. Then `launchctl kill SIGTERM gui/<uid>/<label>` (a graceful SIGTERM, never SIGKILL).
10. **Verify** (one shared verifier for forward deploys, rollbacks and owed rollbacks):
    - the restart counts only when a probe reports `commit === desired` **and** local `/health` answers 200 **and** the pid differs from the pid that was signalled (when it was known); this is polled for `--health-timeout` seconds;
    - then it waits `--settle` seconds (default 15) and re-confirms the same pid, the same commit, a live process and health;
    - then the tunnel check, retrying through the HTTP 530 a Cloudflare tunnel returns for several seconds after a restart (skipped when the tunnel is `none`/absent or with `--no-tunnel-check`);
    - then local health, pid and commit are confirmed **again**, because a daemon can die during a long tunnel wait.
    - A **tunnel-only** failure, with local health still confirmed, is **not** rolled back: the new daemon is serving locally and may already hold new work, and a rollback would not fix a tunnel. The outcome is `deployed-tunnel-unverified`, exit 1, a loud `DEPLOYED-TUNNEL-UNVERIFIED` line, the same `result` in `last-deploy.json`; `rollbackTo` is cleared and the target is **not** a `failedTarget`.
    - **Success** clears the attempt, debt, floor and any refusal in one mandatory state write (including the failed-target mark for a forward success), writes `last-deploy.json` (atomic) and one `deploy.log` line.
11. **Local failure without a qualifying receipt** (wrong commit, wrong pid, unhealthy, died while settling or during the tunnel wait): the target becomes the `failedTarget` and, unless this is recovery with no safe earlier build, the rollback runs in the same run through the same code. If the daemon is busy or unknown, the script waits for idle for up to `--health-timeout` seconds, logging that it waited. **If it is still not idle it stops, leaving the rollback owed**, and touches neither the tree nor the daemon: the next idle tick finishes it. Otherwise it converges the tree to `rollbackTo`, restarts, and verifies the same way with `desired = rollbackTo`. Success clears `rollbackTo`; failure keeps it.

A rollback restores the **checkout and the dashboard build**. It cannot undo anything the new daemon wrote to `~/.chroxy` while it ran.

### Waiting, recovery and the protocol floor

Before changing the forward tree, the script saves `previous` beside the commit
witnesses in `protocols`. Before the signal it atomically records
`attempt: { id, target, previous, signal, signalledAt, protocols }` and, when an
earlier version is available, `rollbackTo`. `signal` starts as `not-sent`, becomes
`unknown` immediately before the command, and becomes `sent` or `not-sent` when
the command returns. `signalledAt` is null until a successful signal is recorded.
Older attempts without `signal` keep the cautious interrupted-attempt behavior.

Recovery has no usable earlier build only while a saved refusal still applies,
the earlier version is marked failed, or the rollback floor rejects it. Without
a refusal, an interrupted build retains its earlier commit; a failed recovery
returns to it when `rollbackCheck` permits. Both unavailable checks allow a down
daemon during recovery, while busy and unknown retain their normal protection.
A failed recovery signal still waits for the service to start itself. When no
earlier build may run, a failed recovery keeps the refusal and floor, marks its
target failed and restores nothing. A newer main or `--retry` can try again.

A refused target that later passes the health and settle checks clears its own
refusal and failed mark. It becomes the earlier version for the next deploy;
its own protocol still protects later backward moves. The same check applies to
a version marked failed that is running when main moves on, and to a server that
was moved since an interrupted deploy. Successful put-backs and
verified deploys clear the saved witnesses and earlier commit through the same
helper, so a completed build cannot grant later down-server recovery permission.
A put-back records its rollback debt before restoring the tree; a failed build
saves that debt with its failed-target mark, so interruption cannot lose it.

| Interrupted or completed step | Next tick |
| --- | --- |
| Witnesses and earlier commit saved, before moving HEAD or finishing the build | If down, build the good target; retain the earlier version for a permitted rollback. |
| Attempt saved with `not-sent`, earlier version still healthy | Cancel the attempt and debt without marking the target failed; retain the floor until a safe put-back or deploy. |
| Signal result `unknown`, or an older attempt without a signal field | Keep the cautious attempt handling: settle the target, wait for a receipt, or attempt the owed rollback through the floor. |
| Signal `sent`, target healthy | Settle it as deployed without another signal. |
| Put-back completed after build failure, busy/down re-check, failed signal, runtime refusal or postpone | Witnesses and earlier commit are cleared; a later down tick follows the ordinary unavailable path. |
| Refused target becomes healthy | Clear its refusal and its failed mark; a later compatible failure returns to this version. |
| Recovery target fails with a compatible earlier version | Roll back to the saved version, or keep that rollback owed while busy. |
| Put-back interrupted before it completes | Finish the saved rollback through the floor, even while the server is down. |

The server's `<configDir>/state-lock-waiting.<pid>.json` contains
`{ pid, commit, kind, startedAt, updatedAt, instance }`, refreshed every 30 seconds.
The script uses bounded reads. Valid fields, a matching live PID, consistent ISO
timestamps and an `updatedAt` less than 90 seconds old and not in the future make
a receipt live; its timestamp need not advance between ticks. Only `contended`
buys a wait. Before any forward build and immediately before its signal, a live
contended receipt for **any commit** blocks deployment, even if an old owner
answers idle. Only `--force` overrides that gate.

An unreadable or unparseable receipt, or a valid receipt timestamp in the future,
buys at most three consecutive ticks, and only while the filename's PID is alive.
One counter on the attempt or refusal tracks that uncertainty. Invalid fields,
dead PIDs, stale receipts and directory-listing failures buy no time. A live
contender wins over unrelated unreadable receipts.

At the health deadline a qualifying receipt returns `waiting-for-lock` (exit 0),
keeping the attempt without marking its target failed. Each later tick first
settles a healthy target without another signal, otherwise waits for the receipt,
otherwise drops the attempt and continues its owed rollback. A target deferred
at least once is marked failed atomically when its attempt is dropped; an attempt
known not to have signalled is cancelled when its earlier version is still
healthy. Other interrupted attempts retain the cautious behavior. Receipts never
prove success or lower the protocol floor.

Before exposing a forward tree, the script persists commit witnesses in
`protocols`. Every backward path, including put-backs without a restart, calls
`checkRollbackTarget`: an absent source protocol imposes no requirement;
otherwise the destination must match it. HEAD already at the destination, or a
destination descending from every witness, is allowed without comparing protocol
values. A Git failure moves nothing and retains debt and failure state for the
next tick; it is not a permanent refusal.

A protocol mismatch records `rollback-refused`, clears the attempt and debt,
keeps the target failed and sends no rollback signal. A refused put-back records
`restore-refused` and leaves the new tree in place; an actual build failure keeps
its failed-target mark so it cannot rebuild every tick. The refusal and witnesses
survive newer main commits until a verified deployment, permitted put-back or
rollback, or a healed refused target settles them.
The service manager may have started the new code before any deploy signal.

Before activating lock-enabled code, update every deploy-script installation and
verify no older tick is still in flight; run a later tick from the updated daily
checkout. Other machines that skip this prerequisite require an attended update.
Legacy scripts ignore the additional state fields and cannot provide the floor. The first lock-enabled deployment has no automatic rollback to
pre-lock code and must be attended. The keeper/client toolkit now includes a
state-family writer, but ordinary server startup does not acquire it yet. There
is a receipt writer and a bounded service-status reader, but startup does not
call the writer yet. There is no active startup lock or tracked state-lock
protocol file in this stage; installing the toolkit does not activate the deploy
floor. Histories with no protocol file impose no protocol restriction. Refs #10318.

### Safety-critical writes are mandatory

`deploy-state.json` holds the existing failure/debt/log fields plus `attempt`, `protocols`, `previous`, bounded waiter counters and the retained refusal cause. Old state files without the new fields still load; the script at `5353422ef` ignores and drops the new fields on write, so it cannot enforce their floor or waiting behavior. Earlier C1b readers reject null `signalledAt` or null recovery `previous`; update all copies before use. Writes are temp file plus rename. Writes of `failedTarget`, `rollbackTo`, the attempt, earlier commit, protocol floor, waiter counters and the build stamp are **mandatory**: if one fails (a full disk, say), the run aborts before its next change, with exit 1 and a loud `ABORTED: ...` console line (outcome `state-write-failed`). Deleting the stamp is mandatory the same way. A state file that cannot be **read** (as opposed to absent) aborts the run too, because `rollbackTo` might be in it, and so does one that parses but whose `rollbackTo` or `failedTarget` is not a commit: an owed rollback must never silently become "up to date". Both are left on disk for the operator to fix or delete. A state file that is corrupt is moved aside to `deploy-state.json.corrupt-<ts>`, logged, and treated as empty. Only the log dedupe key (`lastKey`) is best effort.

### A target that already failed is not retried

When a target rolls back (a failed build, a failed restart, or a local verify failure), its SHA is recorded as `failedTarget` / `failedOutcome`. While `origin/main` is still that commit, later ticks log (once) `skipped: <sha12> already rolled back (<outcome>); waiting for a newer main or --retry` and exit 0 without building anything, so a bad `main` is not rebuilt every ten minutes and the daemon is not restarted twice per retry. A newer `origin/main` clears the record even when that run only defers, except while the failed version is still running, checked out or saved as the earlier commit; keeping that mark prevents rollback to it. `--retry` tries the recorded target once and clears the record if it succeeds. `--force` skips the idle checks only; it does **not** imply `--retry`.

A busy daemon is not a failure: `deferred` outcomes are never recorded as a failed target, so they are retried next tick. A verify failure can be caused by something unrelated to the code (the daemon was hit by something else); the target is then skipped until `main` moves or you run `--retry`.

Things to know:

- **The deploy is not zero-impact on disk, even though the daemon is idle.** For the length of the build, the dashboard `dist` that the running daemon serves is replaced (the build empties it first, so a request during the build can find it missing or half-written), and when a lockfile changed `npm ci` replaces `node_modules` under the running process, where a lazy import can see the new tree. **If a forward `npm ci` fails, `node_modules` stays replaced under the running daemon until the tree is converged back**. The same run attempts restoration when a safe earlier build exists, subject to the protocol floor; otherwise it leaves the tree in place for forward recovery. The idle check is what makes the window acceptable; it does not make it zero, and it can be longer than one build when the daemon turns busy during it.

## The idle definition

The script asks the daemon itself, over loopback HTTP, with the primary token from `connection.json`:

```
GET http://127.0.0.1:<port>/api/daemon/idle     Authorization: Bearer <apiToken>
```

The daemon is idle only when **all** of these hold:

- no session is busy: no turn is running, and no tracked background shell is holding a session busy (`isBusy` covers both);
- no session has a permission request waiting on a human;
- no session has an `AskUserQuestion` waiting on a human;
- no hook-routed permission request is parked on the daemon;
- nothing in the session's `getRestartBlockers()`: work `isBusy` does not report. The base list is background agents that outlived their turn and input accepted into the outgoing queue but not yet dispatched. The Claude CLI session adds messages acknowledged as `queued` while the CLI warms up or respawns. The Claude TUI session adds recent terminal activity, because a turn typed straight into the terminal never sets `isBusy`: any PTY output in the last 30 s (on the same monotonic clock the #6601 readiness signal uses) **or** any `writeTerminalInput` in the last 10 minutes (`terminal input in the last 10m`). The other providers (SDK, Codex, BYOK, Gemini, ACP, claude-channel) queue only in the shared outgoing queue, so they need no override;
- no session's provider has produced output in the last **5 minutes** (`session "main" provider active 42s ago (quiet window 5m)`, #8743). `isBusy` is the daemon's own turn bookkeeping, and when that bookkeeping is wrong a working session reads idle: in trial run B2-cy-codex the daemon took a Codex app-server turn as over while codex kept emitting every few seconds, and the deploy restarted it 17 minutes into the run. The window reads what the provider *said* instead. Every session stamps it from the conversation stream it emits (stream and tool events, messages, results, stops, questions, agent and plan events; never `ready`, `error`, permission prompts, the input queue or housekeeping events: `PROVIDER_ACTIVITY_EVENTS` and `NOT_PROVIDER_ACTIVITY_EVENTS` in `base-session.js`, and a test fails when a forwarded event is in neither). The Codex app-server session also stamps it on every notification that names a thread or a turn, including those that map to no event: a sub-agent's thread, a straggler from a turn codex already ended. A notification that names neither (account rate limits, MCP or skills status) is about the environment and is not counted, nor is `deprecationNotice`. The clock is monotonic; on macOS it does not advance while the machine sleeps, so a session that was active just before a sleep still reads as recent for up to 5 minutes after waking (the safe direction). Each session's age is in the answer as `providerActivityAgeMs` (`null` when its provider has produced nothing since the session was created or restored in this daemon process).

The answer also carries `commit` (the 40-hex commit the daemon process started from, resolved once at startup from its own checkout, or `null` when it cannot say), `pid`, `version` and `startedAt`. The answer lists every session's state and a `reasons` array (for example `session "main" busy: turn`). If the daemon cannot compute any part of the answer, including a missing or throwing `getRestartBlockers()` or one that returns something other than an array of reasons, or a provider-activity age that is missing, throws or is not a whole number of milliseconds, it answers `idle: false`. The route is loopback-only and primary-token-only; see [bearer-token-authority.md](../security/bearer-token-authority.md). The loopback gate parses the peer address strictly (127.0.0.0/8, `::1`, IPv4-mapped 127.x) and rejects any request carrying a `cf-*`, `cdn-loop`, `forwarded`, `x-forwarded-*` or `x-real-ip` header, because Cloudflare can strip the visitor-IP headers; it is defence in depth, and the primary token is the authority. The script reads the port from `connection.json` when `httpUrl` carries one, and otherwise uses 8765. Pass `--port` if your daemon listens elsewhere and is reached through a tunnel.

### Known residuals

- **The probe is a snapshot, not a lock.** There is a sub-second window between the final idle check and the SIGTERM in which newly submitted work can be cut off. A daemon-side maintenance lease, which would make the daemon refuse new work once the deploy has decided to restart, is tracked in #8332.
- **An owed rollback waits out the window too.** After a forward restart fails its health check, the rollback waits for idle (up to `--health-timeout`). Sessions the bad build restored that produce output at startup can hold it off for up to 5 minutes, so the rollback may run one tick later than it would without the window.
- **The deploy that installs the window is judged without it.** The daemon being replaced does not report `providerActivityAgeMs`, so that one restart is judged by the old verdict, and its `restarting:` line says `provider activity not reported` for every session. Protection starts with the next deploy.
- **Untracked work that is silent for 5 minutes still reads as idle.** The window backs up `isBusy`; it does not replace it, and `isBusy` holds a restart off for the whole of a turn the daemon is tracking. What remains is work the daemon does not track, such as a Codex sub-agent after its parent's turn has ended, that sends nothing at all for 5 minutes (one long command with no notification in between).
- **A terminal-typed turn can still read as idle.** The TUI blocker keys off PTY output (30 s) and terminal input (10 min). A turn typed into the terminal that produces no PTY output for 30 s **and** whose last keystroke is more than 10 minutes old reads as idle. The TUI animates a spinner while a turn runs and an idle TUI is silent (measured), so this needs a turn that is genuinely silent for that long.
- **The locality gate does not prove direct local origin.** See [bearer-token-authority.md](../security/bearer-token-authority.md): the primary token is the authority.
- **A bootstrap rollback cannot be certified.** If you bootstrap with `--force` onto a daemon that does not report its commit and the deploy has to roll back, the old daemon still cannot report a commit, so the rollback restart cannot be verified. The tree is restored and the owed rollback is cleared on the next tick with a log line saying the restart could not be certified.

## The dashboard banner: update ready, Restart now, Postpone (#8331)

The deploy is not invisible any more. When `origin/main` is ahead but the daemon is busy, the dashboard shows **Update ready (`<sha7>`) — restarts when idle** with the commit subject and two buttons. It behaves like an app auto-update: a merge queues the update, the daemon restarts itself when idle, and you can hurry it, hold it off, and see afterwards that it happened.

Only a client holding the **primary token** (and not bound to one session) is ever told about any of this, and only such a client may act on it. A paired phone gets neither `daemon_update_status` nor the right to send `daemon_update_action` (it is refused with `NOT_AUTHORIZED` and nothing is written). See [bearer-token-authority.md](../security/bearer-token-authority.md).

### The four files

All are small JSON files in `<configDir>`, written atomically (temp file plus rename). Every one is **best effort**: the script never aborts or changes a deploy's outcome because it could not write or delete one, and both sides treat a missing, malformed or oversized (over 4 KB) file as absent.

The config directory is writable by other local processes, so both sides read these files defensively, through one shared module (`packages/server/src/utils/small-file.js`): a file is opened `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`, must be a **regular file** (a symlink, FIFO, directory or device reads as absent and can never block the daemon or the script), and at most cap + 1 bytes are read. Writes go to a **random** temp name opened `O_EXCL`, through the descriptor, then renamed into place; a planted file or symlink at a guessable name is never followed. Reads accumulate from the one descriptor until end of file (a short read is legal), and an I/O error is reported as a read error, never as corrupt content: a `deploy-state.json` that could not be read aborts the tick and is left in place rather than quarantined. Generic file writes through the dashboard refuse the config directory itself and any file **directly in it** (`Access denied: the chroxy config directory is managed by the daemon`), so `deploy-request.json` and `deploy-postpone.json` can only be written through `daemon_update_action`, which applies the primary-token gate and the busy-session confirmation. Subtrees stay writable on purpose: chroxy's own session worktrees live at `<configDir>/worktrees/<id>` and orchestration worktrees at `<configDir>/orchestration/worktrees`. A write that would **create** a new top-level entry is refused too (`write_file` of `.chroxy/deploy-request.json/x` would otherwise make a directory with a control file's name and wedge every later write of that file): the first path segment under the config root must already be a directory. The parsing rules (what a valid request or postpone is, the request age, the timestamp range 1970-9999) live in one module, `packages/server/src/utils/deploy-control-files.js`, imported by both the daemon and the script.

| File | Written by | Shape | Lifecycle |
|---|---|---|---|
| `pending-update.json` | the script | `{ target, from, subject, commitsAhead, queuedAt, reason }`, `reason` is `busy`, `unknown`, `postponed` or `applying` | Written whenever a **forward** deploy is deferred (busy, cannot confirm idle, postponed, or the daemon turned busy during the build). `queuedAt` is when the update **first** started waiting: a re-write for the same target keeps it, a new target starts a new clock. Rewritten with `reason: "applying"` and an `applyingSince` timestamp **from the moment a restart request is accepted**, and again when a forward deploy passes its gates and starts building, so the banner stops offering buttons that can no longer take effect and the daemon refuses a Postpone in that window. The marker is only believed for 30 minutes (the build timeout plus slack): the daemon reads a missing, invalid or older `applyingSince` as the waiting state before it (`busy`, buttons back), and a tick that does not go on to deploy clears it. Removed on up to date, a verified deploy, a repair, a target that failed (skipped or rolled back), a refusal. `--dry-run` writes nothing. |
| `last-deploy.json` | the script | unchanged | The banner's "Updated to ..." notice reads it. |
| `deploy-postpone.json` | the daemon | `{ target, until, requestedAt }` | Written by **Postpone 1h**. See below. |
| `deploy-request.json` | the daemon | `{ action: "restart-now", target, force, requestedAt, nonce }` | Written by **Restart now**; claimed (renamed) by the script when it reads it. See below. |

### Postpone

`Postpone 1h` writes `deploy-postpone.json` with `until = now + 1h` and `requestedAt = now`. A postpone is honoured only if it is internally sane: `requestedAt` is valid and not more than 5 minutes in the future, and `until - requestedAt` is at most 1 hour and 1 minute. Anything else (a year-9999 deadline, a far-future `requestedAt`, a missing `requestedAt`) is ignored and deleted, and the banner never shows it. The script then defers a **forward deploy whose target equals `target`** until `until`, **even on an idle daemon** (outcome `postponed`, exit 0, `pending-update.json` reason `postponed`, banner "Update `<sha7>` postponed until HH:MM"). It never gates a rollback or a repair, since those are about getting back to a known state. The script deletes the file once it is stale: invalid, expired, for a commit `main` has moved past, or for a commit the daemon already runs. It reads the postpone **again after the build and once more after the final idle probe, immediately before the signal**, so a Postpone that lands while the tick works still holds: the tree is converged back, nothing is signalled, and the outcome is `postponed` (`deferred after build: <sha12> postponed until <iso>`). Once the script writes `applying` the daemon refuses further Postpones outright. `--force` overrides a postpone (it is the operator at the keyboard).

### Restart now

`Restart now` asks the daemon, which computes the **idle verdict with the same function `/api/daemon/idle` answers from**:

- **idle:** it writes `deploy-request.json` with `force: false` and replies. No confirmation is needed.
- **busy:** it writes **nothing** and replies `daemon_update_confirm_required` with the busy reasons and sessions. The dashboard shows a dialog listing what would be interrupted. **Restart anyway** re-sends with `confirmBusy: true`, and only then does it write `force: true`. `force` is always derived on the daemon from its own verdict; the client can only say it confirmed. A verdict that is missing, throws, or is anything but exactly `idle: true` counts as busy.

It also deletes `deploy-postpone.json` (a request outranks a postpone).

The script reads the request under its lock at the start of a tick:

- a request **older than 20 minutes** is ignored and deleted (a click from an hour ago must not restart the daemon now);
- a request whose `target` is **not the forward target** (main moved, or the target already rolled back; a request is not `--retry`) is ignored and deleted;
- otherwise it is **accepted**. It overrides a postpone. `force: true` skips the **busy** gates for that tick's forward deploy to that target, including the re-check after the build. It does **not** skip an unreachable or unknown daemon (only `--force` does), and a rollback that follows a failed health check still waits for idle;
- the request is **claimed atomically**: the file is renamed to `deploy-request.json.claimed-<random>`, the claimed file is read and validated, then deleted. Whatever sits at `deploy-request.json` afterwards is a newer request, which this tick can never delete; the script runs **one more tick** to apply it (it never loops). If the claimed file cannot be **read** (a transient `EAGAIN` or I/O error, as opposed to invalid content) it is put back at the live path with a no-clobber link and left for a later tick: a newer request already there wins and the claimed one is dropped. A claim a crashed tick left behind is removed once it is older than the request TTL. A `--dry-run` only reads the live file and claims nothing.

### Making Restart now immediate: `WatchPaths`

Without anything else a request waits for the next 600 s tick. The `WatchPaths` entry in the plist above makes launchd run one tick the moment `deploy-request.json` is written. Two things to know:

- the script **deleting** the file fires `WatchPaths` once more, so every request costs one extra tick that finds nothing to do (it exits `up to date`, quietly);
- a firing that arrives while a tick holds the lock is skipped (`another deploy is running`), which is why the script drains a newer request itself before it exits.

### What the banner shows, and when it shows nothing

- **Update ready (`<sha7>`) — restarts when idle** with Restart now and Postpone 1h (reason `busy`).
- **Update ready (`<sha7>`) — can't confirm the daemon is idle** (reason `unknown`): only Postpone is offered, because a forced restart never covers a daemon that cannot answer.
- **Restarting to apply `<sha7>`…** with no buttons, while the script is `applying` or a request is waiting. While `applying`, the daemon refuses both actions with `APPLYING`. A request still unclaimed after 30 s reads **Restart requested — applies at the next scheduled check**. A request is honoured for **20 minutes** (twice the 600 s `StartInterval`) so one missed tick does not lose a click.
- **Nothing** when the pending update's target is what the daemon already runs, when it was queued **from** a different commit than the daemon runs (a dev server sharing the config dir), or when the daemon cannot say which commit it runs.

### The "Updated to" notice

After a deploy the dashboard shows **Updated to `<sha7>` — `<subject>`** once per commit (remembered in the browser's `localStorage`; storage that is blocked just means it may show again), only while `last-deploy.json` is under 7 days old and only if the daemon actually runs that commit. A target that rolled back shows **Update `<sha7>` failed and was rolled back**.

## Running it by hand

```bash
PATH="/opt/homebrew/opt/node@22/bin:$PATH" node scripts/deploy-daemon.mjs --dry-run
```

`--dry-run` fetches and then prints what the daemon runs, the checkout `HEAD` and build stamp, the remote tip, any owed rollback and failed target, the `desired` commit, the idle verdict, the commits that would deploy (with subjects), and the steps it would take. It takes no lock and writes nothing: no state, stamp, `last-deploy.json` or `deploy.log` line, and no merge, install, build or restart.

Options: `--checkout <path>` (default `~/Projects/chroxy-daemon`), `--config-dir <path>` (default `$CHROXY_CONFIG_DIR` or `~/.chroxy`), `--label <launchd label>` (default `com.chroxy.server`), `--branch main`, `--remote origin`, `--port <n>` (**required** when the daemon is tunnelled on a non-default port: `connection.json` then carries only the tunnel URL, so the local port cannot be read from it), `--lock-port <n>` (default 47651), `--health-timeout <s>` (default 90), `--settle <s>` (default 15; seconds to wait after the daemon reports the new commit before re-confirming the same pid, commit and health), `--npm <path>`, `--dry-run`, `--force` (skip the idle checks and the need for the daemon to report its commit; everything else still happens), `--retry` (try a target that already rolled back), `--no-tunnel-check`.

### First time: bootstrap with `--force`

The running daemon predates `GET /api/daemon/idle` (it answers 404), or predates its `commit` field, so the script (correctly) cannot certify it and refuses to deploy. The first deploy that brings them in has to be done by you, once, at a moment when you know nothing is running:

```bash
node scripts/deploy-daemon.mjs --force
```

(or update the checkout and restart by hand). From then on the daemon reports its commit and the unattended agent works. `--force` skips the idle gate, so check first that no session is mid-turn. The restarted daemon is still verified by the commit it reports.

## The launchd agent

Save as `~/Library/LaunchAgents/com.chroxy.deploy.plist`. Use the absolute path to Node 22 and to the script **in the daemon checkout** (the script then updates itself along with the code; a running node process has already loaded it, so a mid-run fast-forward cannot corrupt it):

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.chroxy.deploy</string>
  <key>ProgramArguments</key>
  <array>
    <string>/opt/homebrew/opt/node@22/bin/node</string>
    <string>/Users/YOU/Projects/chroxy-daemon/scripts/deploy-daemon.mjs</string>
    <string>--checkout</string>
    <string>/Users/YOU/Projects/chroxy-daemon</string>
  </array>
  <key>StartInterval</key>
  <integer>600</integer>
  <!-- #8331: run one tick the moment the dashboard's "Restart now" writes its
       request. Optional; without it a request waits for the next 600 s tick. -->
  <key>WatchPaths</key>
  <array>
    <string>/Users/YOU/.chroxy/deploy-request.json</string>
  </array>
  <key>RunAtLoad</key>
  <false/>
  <key>StandardOutPath</key>
  <string>/Users/YOU/.chroxy/logs/deploy-agent.out.log</string>
  <key>StandardErrorPath</key>
  <string>/Users/YOU/.chroxy/logs/deploy-agent.err.log</string>
</dict>
</plist>
```

`~/.chroxy/logs/` must exist before the agent first runs (`mkdir -p ~/.chroxy/logs`). The agent has no `KeepAlive`: launchd runs the script every 600 seconds and the script exits. `WatchPaths` is the dashboard's fast path (next section): it must name `<configDir>/deploy-request.json` (use your `CHROXY_CONFIG_DIR` if you set one).

Install and remove:

```bash
launchctl bootstrap gui/$UID ~/Library/LaunchAgents/com.chroxy.deploy.plist
launchctl bootout   gui/$UID ~/Library/LaunchAgents/com.chroxy.deploy.plist
```

Run one tick on demand: `launchctl kickstart gui/$UID/com.chroxy.deploy`.

## Reading the log

`~/.chroxy/logs/deploy.log`, one line per event:

| Line (prefix `<old12>..<new12>` where a range applies) | Meaning |
|---|---|
| `restarting: idle; <n> session(s): "<name>" last provider output <age> ago, ...` | Written immediately before every SIGTERM (#8743): the verdict the restart went out on and how long each session's provider had been silent (at most 20 sessions named, then `+<n> more`; `no provider output` when the daemon says it has produced none, `provider activity not reported` when the daemon did not say). `restarting: busy, restart confirmed by the owner (<reasons>); ...` is a Restart anyway on a busy daemon, `restarting: idle checks skipped (--force)` a `--force` run, and `restarting: daemon down` a rollback onto a daemon that is not running. The outcome follows on the next line; if the tick dies during the restart this line is the last one. |
| `ok` | Deployed and verified: the daemon reports the new commit, from a new pid, healthy, settled, tunnel reachable. |
| `ok (tunnel not checked: <reason>)` | The same, but the tunnel was not looked at: `--no-tunnel-check`, no `connection.json`, no `tunnelMode`, tunnel mode `none`, or a local URL. A rollback line says `(tunnel not checked: <reason>)` the same way. |
| `still deferred since <iso>: <reasons>` | A busy or unknown deferral that has lasted more than 24 hours; it logs once per 24 hours, so a leaked background agent or an always-open shell PTY that starves deploys is visible. Only a tick that clears the condition (up to date, deployed, repaired, rollback completed) ends the streak; a `fetch failed` or `refused` tick does not. |
| `DEPLOYED-TUNNEL-UNVERIFIED: ...` | Healthy and settled locally but the tunnel never answered 200. Not rolled back; check the tunnel. Exit 1. |
| `deferred: busy (...)` / `deferred (rollback to <sha12> is owed): busy (...)` / `... : cannot confirm idle (...)` | Something was running; nothing was touched. Retried next tick. Logged once per target. |
| `deferred: cannot confirm idle (...)` | Daemon unreachable, route missing, or an unreadable answer. Nothing was touched. |
| `deferred: the daemon does not report the commit it runs ...` | An older daemon without the `commit` field; bootstrap once with `--force`. |
| `deferred after build: busy (...)` / `deferred after build: cannot confirm idle (...)` | The daemon turned busy during the build; the tree was converged back to what it runs. Retried next tick. |
| `rollback restart deferred: ...; ... the rollback stays owed` | An owed rollback's tree is built but the daemon turned busy before its restart; the restart waits for idle. |
| `deferred: <sha12> postponed until <iso>` | The owner pressed Postpone 1h in the dashboard (#8331). Nothing was touched; outcome `postponed`, exit 0. Logged once per target and deadline. |
| `deploy request <nonce> accepted for <sha12>[: skipping the idle check, the owner confirmed]` | A fresh Restart now request for the forward target was read (#8331). |
| `ignored a stale deploy request for <sha12> ...` / `ignored a deploy request for <sha12>: ...` / `ignored a malformed deploy-request.json` | The request was older than 20 minutes, for another target, there was nothing to deploy, or it was not a valid request. It was deleted and bought nothing. |
| `could not read deploy-request.json (<code>); it is kept for the next tick` | A transient I/O error (EAGAIN, EIO, EACCES, ...) reading the claimed request. The request is **not** consumed: it was put back at the live path (a newer request already there wins), and the next tick tries again. |
| `dropped an unreadable deploy-request.json (<code>): it is older than the request TTL` | The same request kept failing to read until it was older than 20 minutes, so it could not be honoured anyway and was dropped instead of being retried for ever. Logged once. |
| `cleared a stale "applying" marker in pending-update.json (no live tick owns it)` | A crashed tick left `reason: "applying"` behind (older than 30 minutes, or with no valid `applyingSince`); it was cleared. |
| `removed an expired or superseded deploy-postpone.json` / `removed an invalid deploy-postpone.json` | A postpone that no longer applies, or that failed the sanity bounds above, was cleaned up. |
| `a newer deploy request arrived during the run; running once more to apply it` | Console only: a newer nonce appeared while the tick ran. |
| `skipped: <sha12> already rolled back (<outcome>); waiting for a newer main or --retry` | This target failed before; nothing runs until `main` moves or you pass `--retry`. |
| `repaired checkout to <sha12> (no restart needed)` | The daemon already ran the right commit; only the checkout or build was behind. |
| `repair failed: ...` | The same, but converging the tree failed. Retried next tick. |
| `owed rollback to <sha12> is already satisfied` | A rollback was owed but the daemon, checkout and build already match. |
| `restored the checkout to <sha12>; the daemon has no /api/daemon/idle route (or reports no commit), so a restart could not be certified and was NOT attempted ...` | An owed rollback to a daemon that cannot report a commit (outcome `rollback-manual-restart`, exit 1): the tree was restored and the owed rollback cleared. Restart the daemon by hand or run once with `--force`. See "A bootstrap rollback cannot be certified". |
| `rolled-back (build failed: ...)` | The install or build of the target failed (the reason is the first few lines that look like an error, not the stack frames after them); the tree is back on the running commit and the daemon was never touched. |
| `rolled-back (restart failed: ...)` | `launchctl kill` failed; nothing was signalled; the tree was put back. |
| `health failed: ... Rolling back to <sha12>.` | The restarted daemon was not verified (wrong commit, pid, unhealthy, or died while settling or during the tunnel wait). The rollback follows. |
| `rollback waited <n>s for the daemon to go idle` | The rollback held its SIGTERM for a busy daemon. |
| `ROLLBACK-OWED to <sha12>: the daemon is still not idle after <n>s ...` | The rollback could not run because the daemon never went idle (busy, or unknown: a timeout or a 500); nothing was touched; the next idle tick completes it. Exit 1. |
| `rolled-back to <sha12>` / `rollback completed to <sha12>` | A rollback was verified (right after a failed deploy / on a later tick). |
| `waiting-for-lock: ...` | A live contended waiter blocks a forward deploy, or a qualifying receipt defers a saved attempt/recovery. Exit 0; any attempt stays. |
| `rollback-refused: ...` / `restore-refused: ...` | The destination predates a saved lock protocol. HEAD stays in place; no rollback signal is sent. Exit 1; deploy a compatible fix forward. |
| `ROLLBACK-FAILED (...)` | A rollback step failed (tree, build or verify). The rollback stays owed and the next tick retries. Go and look at launchd and the checkout. |
| `ROLLBACK-FAILED after a failed build ...` / `... after the daemon turned ...` | The same, while restoring the tree after a failed build or a busy re-check. |
| `refused-runtime: ...` | The exact replacement executable or the deploy job's own Node.js failed preflight. Before-build refusal preserves HEAD, dependencies and the build stamp, sends no restart signal, and retries on later ticks with a visible pending state and daily reminder. A failure after build is checked again before signalling. An owed rollback stays owed; after failed health, the running server remains unhealthy until rollback succeeds. Targets without state-keeper.js in git use a clearly logged version-only check in either direction; a tracked keeper missing on disk refuses. Service Node options are not checked. |
| `refused: ...` | Not a git checkout, dirty tree, wrong branch, unresolvable refs, or the target is not a fast-forward (diverged or ahead). Fix the checkout; the script will not. |
| `fetch failed: ...` | `git fetch` failed (offline, auth). Retried next tick. |
| `deploy-state.json unreadable; keeping a copy at <path>` | A corrupt state file was moved aside and treated as empty. |
| `failed recovery: ...` | Recovery failed; the target is marked failed, the refusal is kept, nothing is restored or rolled back. A newer main or `--retry` can recover. |
| `failed: ...` | An unexpected error, including a transient protocol read failure; the next tick retries retained debt. |

Console only (no `deploy.log` line): `up to date at <sha12>`, `another deploy is running (or port N is in use); skipping this run`, `ABORTED: ...` (a mandatory write or an unreadable state file stopped the run), and every `[dry-run]` line.

`~/.chroxy/pending-update.json`, `deploy-postpone.json` and `deploy-request.json` are the dashboard banner's files (see above). `~/.chroxy/last-deploy.json` holds the most recent verified result, `~/.chroxy/deploy-state.json` holds failure/debt state, the attempt, earlier commit, protocol witnesses, bounded waiter counters, refusal cause and the log dedupe key, `~/.chroxy/deploy-build.json` is the build stamp, and the launchd stdout/stderr logs above hold the one-line-per-tick console output.

## Rolling back by hand

```bash
cd ~/Projects/chroxy-daemon
launchctl bootout gui/$UID ~/Library/LaunchAgents/com.chroxy.deploy.plist   # stop the agent first
cat ~/.chroxy/last-deploy.json            # "from" is the commit to return to
rm -f ~/.chroxy/deploy-build.json         # the stamp must not certify a build you are about to replace
git reset --hard <from>
npm ci --no-audit --no-fund               # only if package-lock.json differs between the two commits
npm run build -w @chroxy/dashboard
launchctl kill SIGTERM gui/$UID/com.chroxy.server
```

Resetting by hand leaves the checkout behind `origin/main`, so a running agent would deploy `main` again on its next tick; that is why it is stopped first. When you start it again, a tick that finds the daemon on the right commit but no stamp simply rebuilds (`repaired checkout ...`). Preserve the protocol floor in `deploy-state.json`; deleting the file can erase the evidence that prevents pre-lock code from starting. A manual rollback must retain compatibility with every protocol the deployed code may have used.

A rollback to source predating this runtime preflight requires restarting the supervisor to load that older implementation.
