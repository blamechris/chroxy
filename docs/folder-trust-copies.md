# Linked worktree copy trust

A main checkout can be approved for matching linked worktrees. The owner reviews
both the unchanged direct digest and a separate `copyDigest`. Older clients can
still approve folders directly; they do not approve copy sets. Existing approvals
need this extra review once before any copy inherits trust.

A copy must be the linked worktree's top level on a non-Windows host. Chroxy reads
Git's administrative pointer, common directory and back-link without running Git.
A separate walk compares instruction files, the whole `.claude` tree, MCP files,
imports and applicable ancestor files. It follows imports for at most four hops.
Claude 2.1.346 reads imports from parsed Markdown, so emphasis, links and other
markup decide where a path ends. The walk does not copy that parser: every prefix of
the text after an `@`, up to a space, is a candidate, and those that exist as files
are compared. Escaped spaces, absolute and home-relative paths are covered; bare `~`
means home. Text a prefix cannot cover refuses copy trust and names the file: a
backslash not before a space or tab, a comment opening inside the text, a run over
1,024 characters, or more than 50,000 candidates in one file. This also bounds time
and memory.
A name that programs may read differently also refuses: a form that composition (NFC)
would change, such as a decomposed accent, text that did not decode, or characters
this Unicode version does not know. This covers the checkout folder, link targets and
imports; for folders and links, not where the filesystem gives both forms one entry,
as APFS on macOS does. An import written in such a form always refuses, even when the
file is missing. So does any file name in the compared tree that did not decode.
Ambiguous normalized keys refuse copy trust rather than silently discarding a loaded
file.
A relative import is compared both beside the link and beside the real file, since
Claude uses the latter. A folder holding a non-ASCII name refuses copy trust when
the filesystem opens one of Claude's fixed names there under another spelling.
A nested worktree must still hold its own copy of every approved file.
Symlinks bind both their relative target and loaded contents. The walk skips `.git`
and, outside `.claude`, untracked `node_modules`. A `.git` folder below a `.claude`
subfolder refuses copy trust; tracked dependencies make the copy ineligible.
A main folder whose own `.git` is a link can be trusted directly, but refuses copy trust:
its worktrees need their own approval.
Worktrees are excluded from a main scan only after proving their back-link.

Command-bearing settings, plugins, workflows, nonempty environment overrides,
path-valued settings and unknown configuration keys refuse copy trust.
Every Markdown file under `.claude` has its frontmatter classified, including
commands, output styles, rules and future kinds. BOMs, leading blank lines,
CR-only line endings and delimiters with trailing whitespace cannot hide metadata.
Classification uses components inside `.claude`, never unrelated parent names. Refusals
never change the direct digest or prevent a separate direct approval. Each index,
file, directory and parse is bounded; an error or incomplete comparison means no
copy trust. Policy 3 includes these import and frontmatter checks and reads every
folder under `.claude`, whatever its name; copy sets approved under an older policy
require review again. Direct approvals survive.

The resolver checks a worktree-specific deny first, then a direct approval, then
copy eligibility. A stale direct approval does not fall through to copy trust.
Version 2 direct approvals have separate version 3 copy-set records. A copy set
is valid only while its `directDigest` matches the main record. Stopping trust in
a worktree deletes its direct approval and writes a deny in the same locked write.
An older daemon drops the copy sets and denies together; the revoked direct
record remains absent. Trusting the worktree again clears its deny and writes a
new direct approval, including after a move.

Loading retains every well-formed deny. A failed, timed-out or racing worktree
proof never removes one. Locked writes may prune an admin back-link confirmed
absent (`ENOENT`/`ENOTDIR`) or positively replaced, and only when main's own repository
is present and the revoked path no longer holds a worktree. A deny that followed one
move does not follow a second one after main has moved too. Other errors retain the deny;
an uncertain deny at the same path means untrusted. Denies follow the main-owned
admin slot across `git worktree move`. Repair may replace the back-link inode:
if it still names the same folder or proves the same admin slot, the deny remains.
Ambiguous replacement is deliberately retained until explicit trust or positive
pruning; a temporary proof failure is never evidence of replacement.

Primary-only trust handlers accept optional `copyDigest`, `target: main`, and
untrust `scope: copy|main`. The main path is derived by the server, never accepted
from a client. Omitted scope behaves like `copy`: it removes direct approval and
saves a deny. A proved worktree is denied by identity, so the deny follows a move and
ends with the worktree. Any other folder, including a worktree that cannot be proved
at that moment, is denied by path until it is trusted again (recreating a removed
worktree under the same name also keeps the deny); that deny does not follow
a move. Untrusting main preserves direct worktree approvals. Main changes
notify dependent sessions on success and failure. Cached dependencies retain at
most 1,024 sessions and are pruned against the live session list on broadcast.
Bound clients receive the session's
trust status and when it applies, and nothing about the review or approval.

Copy launch verification uses one fresh worker request, never the display cache.
Launch checks deny, direct approval, then copy preconditions, and scans nothing
when those already refuse. Direct launch uses
only the existing direct scan, without a copy walk. A worktree with no approved
main or matching current-policy sibling also skips copy walks. Eligible copy
walks and verification share a three-second budget, below the five-second worker
timeout. Display and approval still build the review, but a copy failure cannot
change direct status, digest or summary; no partial failed review is approvable.
The status line requires a direct record, never walks a copy set, and uses user settings in an inherited
copy. Web tasks do not inherit copy trust until cloud settings behavior has been
verified. Docker providers use the host working path for their trust decision.
No launch includes the `local` settings source.

## Limits

- This checks launch-time files. Claude reads files after the check and can reload
  changes during a session; edits after launch are not checked until the next launch.
- Approved skill or command bodies can name scripts that differ in the worktree.
  Their explicit invocation is not an automatic configuration command.
- Untracked `node_modules` outside `.claude` is skipped. Rules there may load if Claude reads files there.
- Real-binary load-surface validation is required before delivery. Runtime files
  found to affect launch must be compared or make a copy ineligible.

## Coordinator smoke checklist (no scripts)

- Record the installed Claude version and use disposable main/worktree fixtures.
- Approve main's direct and copy digests. Confirm a matching worktree loads project
  markers through SDK, CLI and TUI; confirm a changed worktree loads only user markers.
- Check agents, commands and skills read-through from main, both with and without
  the corresponding directory in the worktree. Change directory presence between launches.
- Check a worktree nested under main's `.claude/worktrees`, moved/repaired worktrees,
  changed main rules, denial, direct re-trust, main revocation and old direct records.
- Exercise instruction imports in fences, spans, escaped spaces and home-relative
  paths; compare the observed import grammar with the scanner's candidate set.
- Check whether `.env`, `.npmrc` or `bunfig.toml` in the worktree changes the binary's
  behavior. Compare or refuse every additional effective load surface before shipping.
- Check agent-memory churn and record how often it makes main approval stale.
- Check cloud `--teleport` with setting sources before enabling web-task copy trust;
  it remains disabled until that evidence exists.
- Confirm `settings.local.json` never loads and inherited copies use user status-line
  settings. Confirm changes during a running session are labelled for the next launch.
- Record actual observations and any remaining gaps; do not infer runtime behavior
  from mocked launch tests.
