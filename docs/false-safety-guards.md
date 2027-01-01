# False-Safety Guards

> A guard that cannot fail is worse than no guard. No guard leaves you cautious;
> a green one that never checks anything makes you confident and wrong.

Seven of these were found in a single day (2026-08-15), and the catalogue has
kept growing since. Every one had passed unit tests, lint, typecheck, and CI
continuously — in some cases for months — because **the defect is invisible to
any check that only asks "did it report success?"**

Each entry below cites its issue, and the fix is the PR that closes it; consult
those rather than a tally here, which would be stale the moment one merges.

This document exists because the seventh was found inside the fix for the sixth.
The pattern recurs faster than it gets recognised, so it is written down.

## The shape

A guard exhibits false safety when **success and not-checking are the same
observable outcome**. Five ways that happens:

| mode | what it looks like |
|---|---|
| **Never ran** | The guard's precondition is false, so its body is skipped. Exit 0. |
| **Checked the wrong thing** | It verifies something already known good, not the artifact that can break. |
| **Checked a subset** | It iterates a hardcoded list while the real set grows past it. |
| **Silently skipped an input** | An unrecognised shape is filtered out instead of raising. |
| **Never reached** | The guard is correct, but only some callers route through it. It passes every input it sees, and never sees the rest. |

In all five, the check *emits* success. Nothing distinguishes "verified" from
"declined to verify".

The fifth is the hardest to see, because the guard itself is not wrong — you can
read it line by line and find no defect. What is wrong is the wiring between it
and the callers it is supposed to cover, which is not visible from either end.

## The catalogue

### 1. The gate that never ran — `#7184`

`auto-tag-on-release.yml` fires only on a merge subject matching
`^chore\(release\): cut vX.Y.Z`. Merge a release PR under any other subject and
the job's `if:` is false, the job never runs, **and the PR is green**. A
workflow that did not run is indistinguishable from one that passed.

Cost: two missed releases. `#4627` (v0.9.13–v0.9.19), then `0.10.0` merged as
`chore(release): 0.10.0 — codex controllable like Claude by default` — no
`cut v`, no tag, and a 463-commit untagged gap that went unnoticed for two
months. `#7156` is the general form: a non-required workflow can be dead for its
entire life and produce the same signal as a healthy repo.

### 2. The check that tested the source tree, never the artifact — `#7189`

Every check in the repo validated the working tree. None packed a tarball and
ran it. Three packaging defects reached the edge of an irreversible npm publish
with all of CI green, because each one only broke the *packed artifact*:
sibling ranges resolving a stale published version, `@chroxy/protocol` shipping
zero `dist/*.js` (no `files` field → npm fell back to `.gitignore`, which
ignores `dist/`), and `@chroxy/store-core` shipping raw `*.test.ts` with a root
export Node refuses to load. All three installed cleanly and failed on first
import.

### 3. The list that stopped growing — `#7192`

The fix for (2) verified a **hardcoded** list of four entry points. The
manifest declared six. `@chroxy/protocol/schemas` and `/handler-coverage` were
outside the gate, and the gate reported full coverage.

### 4. The rewrite that skipped what it could not find — `#7195`

`bump-version.sh` rewrote two version references in `CLAUDE.md`, and used
`continue` to skip past any pattern that did not match. Reword either line and
the rewrite becomes a no-op that still exits 0 — a fail-open on precisely the
drift it was added to prevent.

### 5. The self-check that imported known-good paths — `#7197`

`build-publish-dir.mjs` proved its entry points load by importing a **hardcoded
literal list**, not the `exports` map it had just written. Point `exports` at a
typo and the check imports the correct file anyway, prints `✓`, and the break
surfaces only for the npm consumer resolving through `exports`.

### 6. The derivation that read one key — `#7210`

The fix for (5) read only `.import`. A `require`-only or nested-condition export
yielded no target, was dropped by a `.filter`, and never appeared in the output.
**Found inside the fix for the previous entry**, which had claimed "a
newly-added export is covered automatically".

### 7. The guard defeated by a symlink — `#7198`, `#7213`

Node's ESM loader resolves symlinks in `import.meta.url`; `process.argv[1]` is
whatever the caller typed. Neither `resolve()` nor `pathToFileURL()` follows
symlinks:

```
import.meta.url        : file:///private/tmp/x/probe.mjs
pathToFileURL(argv[1]) : file:///tmp/x/probe.mjs
guard would be         : false
```

Run through macOS's `/tmp` → `/private/tmp` symlink and the guard reads false,
`main()` never runs, and the process exits 0 having done nothing. Four files
across three spellings — including the `pathToFileURL` form, which *looks* more
careful than the others and is equally broken.

### 8. The sandbox that guarded two of four import forms — `#7262`

`packages/server/tests/_setup.mjs` patches the write-side of `node:fs` so a test
that forgets a temp path fails loudly instead of clobbering the developer's real
`~/.chroxy` (`#4633`). It patches the live CJS `module.exports`, and a comment
asserted that named importers therefore see the patch too. Measured under the
real harness, they did not:

```
CJS require        : patchedWriteFileSync
ESM default import : patchedWriteFileSync
ESM namespace      : writeFileSync      <-- UNPATCHED
ESM named import   : writeFileSync      <-- UNPATCHED
```

Node builds the `node:fs` synthetic ESM module lazily, snapshotting its named
exports off `module.exports` at the first ESM import of it. `_setup.mjs` opened
with `import { mkdtempSync } from 'node:fs'` — and ESM imports evaluate before
the module body, so that one line took the snapshot from the unpatched object
before the body could patch anything. **The guard disarmed itself, in its own
first line, for the 45 modules under `src/` that import a write-side `fs`
function by name.**

Nothing could see it. The guard still fired correctly for every caller that
reached it, so its output was right; only its reach was wrong. `node:fs/promises`
is the control that proves the mechanism — a separate synthetic module,
never ESM-imported by `_setup.mjs`, and all four of *its* binding forms were
guarded the whole time.

What the reach was hiding: `tests/http-routes.test.js` renamed the developer's
real `~/.chroxy/connection.json` aside in a `before` hook and moved it back in
`after` — so a crash, a test timeout, or a SIGKILL between the two left a
running daemon's connection info stranded under a `.test-backup` suffix. It had
also been unnecessary for some time, since `readConnectionInfo()` now resolves
through the `CHROXY_CONFIG_DIR` redirect that `_setup.mjs` already points at a
tmp dir. Arming the guard surfaced it on the first run.

Two lessons specific to this mode. **A binding is not a value**: patching an
object only reaches consumers who read through that object, and in ESM the
consumer's import form decides that — invisibly, at link time, from a different
file. And **the probe must use the same binding form as the code it vouches
for**: the first check of this sandbox during `#7254` used a default import,
reported the guard working, and was right about the only form it tested.

### 9. The sandbox that guarded a named list, not a category — `#7267`

Found inside the fix for the eighth, which is how this document started.

Making the guard visible to named importers (`#7262`) turned its *reach* into
its only remaining problem — and its reach was a hand-written list of twelve
method names. Everything that deletes, copies, links or changes a mode was
outside it. Measured under the real harness, against the developer's live
`~/.chroxy`:

```
writeFileSync mkdirSync openSync   GUARDED
truncateSync                       GUARDED — but only because it opens 'r+'
                                             and trips openSync
unlinkSync rmSync rmdirSync        unguarded   (34 unlinkSync call sites in src/,
chmodSync symlinkSync linkSync     unguarded    more than openSync's 14)
cpSync copyFileSync                unguarded — and these CREATE
fs.writeFile(path, data, cb)       unguarded — the whole callback surface
```

`cpSync` is the one worth remembering. A probe aimed at a path whose parent
directory did **not** exist — chosen precisely so a failing measurement could
create nothing — left a real directory tree inside the developer's live
`~/.chroxy`, because `cpSync` creates the destination's parents before it fails.
The safety argument was sound for every other API and wrong for that one, and
nothing in the guard, the suite, lint or CI said a word.

The fix is one exported array (`scripts/lib/test-fs-sandbox.mjs`) that expands
to the patch list *and* to the probes asserting each patch fires, plus a
complement (`FS_EXEMPTIONS`) that classifies every remaining `fs` function with
a reason — so `GUARDED ∪ EXEMPT` must cover the live surface exactly, and a Node
release that adds a path-taking mutator turns the suite red instead of widening
the hole.

**The part that is not obvious: a derived assertion cannot test the parameter it
derives from.** Both lists expand from rows like `{ base: 'rename', paths: 2 }`,
so narrowing one to `paths: 1` deletes the guard on the second argument *and*
the probe that would have caught it — and the suite stays green while
`rename(tmp, '~/.chroxy/session-state.json')` walks through. That mutation was
run, and it passed. Which arguments are paths is therefore stated a second time,
deliberately, as a specification with a reason per row; it is the only thing in
the change written twice.

### 10. The list that lived in CI config — `#7270`

`Server Windows Tests` passed an explicit list of **eight** test files to
`node --test` while `packages/server/tests/` grew to **553**. The list was
curated on purpose — much of the suite needs node-pty or POSIX signals — but a
newly added, genuinely cross-platform test was never run on Windows and nobody
was told. `#7266` added `setup-sandbox-binding-forms.test.js`, which is entirely
about path handling and errno behaviour and is exactly what Windows coverage is
for; the job passed in 58 seconds without executing it.

Mode (3), "checked a subset" — but this is the first entry where the list lives
in **CI configuration** rather than in a script, which is why no test, lint or
review of the code could have found it. The green came from a job that was
working perfectly on everything it was pointed at.

The fix inverts it, per this document's own guidance: walk every `*.test.js`,
subtract a manifest of exemptions each carrying a reason category and a measured
symptom, run the rest. Coverage went from 8 files / 193 tests to 480 / 10,929.
There is no "unclassified" state to detect afterwards — an unclassified
POSIX-only file makes the job red in its own TAP output, naming itself.

**Two things it taught that the earlier entries did not.**

The measurement had to come first. Seeding the exemption list by grep would have
been wrong in *both* directions: `built-in-tools/bash-exec.test.js` contains no
`spawn(` at all while the module it tests spawns `bash -c`, and all 46 files
matching `/docker/i` drive fakes and pass fine. Every row was seeded from
running that file on a real Windows host.

And the fix's first real run contained the next instance, one level down. The
runner counted `# fail` and not `# cancelled`, and Windows reported **`# fail 0`
alongside `# cancelled 33`** — a cancelled test produced no result at all, so
"33 tests never ran" and "everything passed" were the same observable outcome.
That is now checked, along with a non-zero child exit the TAP summary cannot
account for. Note `assert-test-count.mjs` parses only `# tests` and `# fail`
too; it propagates node's exit code, so it is not necessarily blind, but it
cannot itself tell a cancelled test from a passing one.

### 11. The deny-everything check whose negative tests all passed — `#7273`

`validatePathWithinCwd` asked "is this path inside the project?" with
`realAbsPath.startsWith(cwdReal + '/')`. On Windows every path `realpath()`
returns is backslash-separated, so the prefix never matched and the answer was
**always no**. 63 assertions across 15 server test files failed with variants of
`Access denied: ... restricted to the project directory` for paths plainly
inside the project.

That part was noisy, and noisy bugs get fixed. The false safety is what the
noise hid.

A containment check that denies *everything* also denies traversal. So every
NEGATIVE test — the ones asserting that `../../etc/passwd` is refused, that a
symlink escaping the workspace is refused, that an out-of-home directory is
refused — **passed on Windows, for the wrong reason, and would have kept passing
with the check deleted outright**. `tests/ws-file-ops-git-paths.test.js` is the
clearest case: every negative assertion in it was green on Windows while the
function it tests was incapable of returning `true`.

This is mode (1), "reported success without checking", inverted: the guard was
so broken it satisfied its own adversarial tests. The tell is that the positive
and negative cases were not independent — one bug flipped both, and only one of
them complained.

**What it cost to find.** The direction is the whole finding, and grep cannot
give you it. Fixing the separator turned `rejects symlink inside home that points
outside home (#662)` from green to red — which read as a regression and was not
one: `os.tmpdir()` on Windows is `C:\Users\<u>\AppData\Local\Temp`, i.e.
INSIDE `os.homedir()`, so that fixture's "outside home" target had never been
outside home. The test had been asserting a true conclusion from a false premise,
and only a working containment check could reveal it (`#7285`).

**And the same expression failed OPEN elsewhere.** The `relative()`-based
spelling of the same question — `rel.startsWith('..')`, used for `file_ref`
attachment containment — is not merely wrong on Windows, it is exploitable.
`path.win32.relative()` returns a `..`-prefixed path only when both sides share
a ROOT; across roots it hands back the target verbatim, which does not start with
`..`. So `D:\secrets\x`, `\\host\share\x` and `\\?\C:\Users\<u>\.ssh\id_rsa`
all read as "inside the project". The paired round-trip guard,
`resolve(cwd, rel) !== absPath`, is a tautology for exactly those inputs and
caught nothing. **No test failed** — that seam is silent, not noisy, so it was
not among the 15 red files and no fixture ever asked the question.

The fix is one root-aware predicate — `packages/server/src/utils/path-containment.js`
— replacing six hand-rolled copies in three different spellings. Its test binds
the shipping implementation to `path.win32` and `path.posix` in turn, so a
POSIX-only CI run catches a Windows regression; that matters because
`Server Windows Tests` ran on a single self-hosted box at the time, and a guard
that can only go red on one machine will eventually go quiet. It now runs on
GitHub-hosted Windows for every event (#10016); the POSIX proof remains useful.
All four historical spellings were mutation-proved to fail it.

**The trap in the obvious fix.** `root + sep` — the one-character correction —
is also wrong, on both platforms: `'C:\Documents'.startsWith('C:\' + '\')` and
`'/tmp'.startsWith('/' + '/')` are both false, so any root that already ends in
a separator denies everything. Two of the six copies had already "fixed" it that
way.

### 12. The guard that validated one language and executed another — `#7281`

`gitStage` resolved the client's string to an absolute path, asked
`validatePathWithinCwd` whether that path was inside the project, and — having
been told yes — handed **the client's original string** to `git add`.

The check was correct. The path it checked was never the thing that ran.
`git add` takes a *pathspec*, not a path, and a pathspec has its own grammar.
`:/` resolves, as a filesystem path, to a harmless `<cwd>/:` that is plainly
inside the project; to git it means "from the repository root". From a session
confined to a subdirectory, one WebSocket message staged files above the
workspace root, and the server replied `error: null`.

Two grammars, two mechanisms: root-anchoring (`:/`, `:(top)`, `:/*`,
`:(top,glob)**`) re-bases the pathspec on the repo root, and exclusion-only
(`:!x`, `:(exclude)x`) means "everything except", resolved repo-wide.

**Why no test caught it.** Every fixture in `ws-file-ops-git-paths.test.js` and
`git-stage-commit.test.js` used the repo root as the session cwd — the one
topology in which `:/` has nothing to reach. The suite tested the escape
mechanism it knew about (`../`, correctly refused) and never asked about the
one that worked. Fixture *geometry*, not payload, was what made the bug
invisible; a reviewer scanning six adversarial payloads in a describe block
named "path validation" would reasonably conclude the surface was covered.

**The fix has two halves and needs both.** `--literal-pathspecs` disables the
magic; handing git the validated path restores "what is checked is what runs".
Re-deriving the path alone is *not* sufficient — `relative()` leaves
`:/etc/shadow` byte-identical.

**Two traps inside the fix**, both found by review after the first cut shipped:

- Deriving the pathspec from the validator's `realPath` stages a symlink's
  TARGET. Deriving it from the lexical `absPath` can point *out* of the cwd,
  because containment is decided on `realPath` — so it says yes to a path that
  merely reaches the cwd through a symlink or an aliased prefix (the ordinary
  macOS `/var` → `/private/var` case, not an attack). Neither alone is right.
- Falling back to `realPath` then re-introduces the original sin in miniature:
  when the fallback yields an empty relative path, answering `'.'` turns a
  one-path request into a whole-cwd stage. Measured: `['../aliasdir']` staged
  every file in the cwd, `error: null`.

**And the flag is silent on half the surface.** `git reset` does not error on a
non-matching pathspec the way `git add` does, so deleting `--literal-pathspecs`
from the unstage invocation left all 31 tests green. The guard needed its own
positive control: a file whose name begins with `:` is unstageable *without* the
flag and unstageable *with* it, so the assertion goes red the moment the flag is
dropped. The stage half has the mirror control.

**Environment can refuse the fix outright.** git rejects `--literal-pathspecs`
when the environment also selects another global pathspec mode, so an inherited
`GIT_GLOB_PATHSPECS=1` or `GIT_ICASE_PATHSPECS=1` would make *every* stage die
with `fatal: global 'literal' pathspec setting is incompatible with all other
global pathspec settings`. The daemon inherits the user's shell environment;
those variables are dropped for our own invocations.

The generalisation is worth more than the instance: **whenever a validated value
is handed to something that parses it under a different grammar — a pathspec, a
revision, a glob, a shell word, a URL — the validation proves nothing.** The
sibling instances that audit turned up are `#7290` (a revision allowlist whose
comment claims it blocks flags, while `-` is inside its character class) and
`#7291`/`#7342` (client prompts in positional argv slots with no `--`) — all
now catalogued as entry 13.

### 13. The allowlist that permitted what its comment forbade — `#7290`, `#7291`

`#7290` and `#7291` are both closed. The `codex-session.js` half outlived the
first fix by two months for a mechanical reason worth recording: it needed an
argv reorder around a documented `--sandbox`-before-`resume` invariant that
only the repo's spawn-and-assert clap harness can verify, and that harness
needs a working codex binary. `#7342` finished it against codex-cli 0.154.0 —
the prompt now sits behind a `--` terminator on both branches with every flag
moved ahead of it, and `tests/integration/codex-spawn-argv.integration.test.js`
spawns the real binary on a dash-leading prompt (plus a hand-built pre-fix
control that must stay red) rather than asserting an argv shape alone. The same
PR took gemini's `-p <text>` / `-m <id>` to the `=`-joined form that CLI's
`requiresArg` flags require.

Entry 12 predicted these two as its siblings. Both are the same shape: a guard
whose *comment* describes a stronger check than its *code* performs.

`getDiff` validated a client-controlled revision with

```js
// Validate ref name to prevent git flag injection
const diffBase = /^[a-zA-Z0-9._\-\/~^@{}:]+$/.test(rawBase) ? rawBase : 'HEAD'
```

`-` is inside the character class, so it is a permitted *character*, and the
regex has nothing to say about *position*. Measured against git 2.54.0, every
single-token option passed and was then parsed as an option: `--stat`, `-p`,
`--raw`, `--exit-code`, `--ext-diff`, `--word-diff`, `-U99999`, `-O<path>`.
Only forms containing `=` were blocked, and only because `=` is absent from the
class — an accident, not a defence.

**The impact was larger than "git errors out".** `git diff -O<file>` reads
`<file>` as a diff orderfile, and `getDiff` forwards raw git stderr to the
client (`error: err.message`). So `-O` is a file existence/readability oracle
over the entire filesystem, as the daemon user, escaping the session cwd
completely, with the answer returned on the wire:

```
-O/etc/passwd                        -> (silent: readable)
-O/etc/shadow                        -> fatal: failed to read orderfile … No such file or directory
-O/Users/<you>/.ssh                  -> fatal: … Is a directory
-O/Users/<you>/.chroxy/config.json   -> (silent: readable — outside the workspace)
```

Absolute paths, deliberately. git receives these as one argv element with no
shell anywhere on the path, so a `~` is never expanded — `-O~/.ssh` only ever
reports "No such file". A tilde in a table like this turns a reproducible
measurement into a claim nobody can re-run, which is the failure mode this
document is about.

The field is unconstrained on the wire: `GetDiffSchema` is
`z.object({ type: z.literal('get_diff') }).passthrough()`, so nothing upstream
narrows it either.

**`#7290`'s fix closed the leading-dash route and only that.** Said plainly
because the first draft of this entry did not: `:` and `/` were both in the
charset allowlist, and git's stderr was still forwarded verbatim, so a path
oracle needing no dash at all survived it —

```
base='HEAD:/etc/passwd'  -> fatal: path '/etc/passwd' exists on disk, but not in 'HEAD'
base='HEAD:absent'       -> fatal: path 'absent' does not exist in 'HEAD'
base='/etc/passwd'       -> fatal: '/etc/passwd' is outside repository at '<cwdReal>'
base='/no/such/file'     -> fatal: ambiguous argument …
```

A guard entry that overstates its own reach is the same defect in miniature,
which is why it was corrected here rather than left to read as sealed.

**That surviving route is now closed too — `#7298`.** The lesson it adds is
about the shape of the guard, not about one more character in a class: **a
charset allowlist is a narrowing, never a decision.** It cannot tell a
revision from a path, so every round of it is a round of guessing which
characters a path needs — and `HEAD:<path>` needs none that a branch name does
not. The fix stops pattern-matching the base and **resolves** it instead:

```js
git rev-parse --verify --quiet <base>^{commit}
```

Only a revision naming a real commit in *this* repo reaches `git diff`;
anything else falls back to `HEAD` — the pre-existing contract for an unusable
base — without git ever being asked the client's question. `--verify --quiet`
is silent on failure (exit 1, empty stderr, for all four probes above), so the
resolution step is not itself an oracle. `:` came out of the charset in the
same change, because `<rev>:<path>` names a blob and never a commit.

**The second half was not optional, and neither was the first.** Raw git
stderr no longer goes to the client at all — the wire gets a fixed
`'Failed to run git diff'` and the detail is logged server-side — because half
1 keeps only the *client's own string* out of git's error, while any git
failure can still name a path of its own (the workspace, an object, a config).
`base='/etc/passwd'` leaked `cwdReal`, the daemon's absolute workspace path,
through exactly that channel.

**Half 2 first went into the branch the issue had measured, and only that
one** — the shape this catalogue calls *a guard wired to only some of its
callers*. `getDiff` has three reply branches that carried a raw `err.message`,
and the fix reached one. The other two survived a review that had the issue
open in front of it, because the issue named the `git diff` catch by name and
the sweep was never widened past it. The sharper of the two needs **no crafted
base at all**: the function's outer catch wraps `resolveSessionCwd`, whose
`realpath()` throws

```
ENOENT: no such file or directory, realpath '<cwdReal>'
```

once the session cwd is gone (a removed worktree, an unmounted volume, a
rename) — the same `cwdReal` on the wire that the issue is about, reachable by
a bound share-a-session client sending a bare `get_diff`. The third, the
`rev-parse --git-dir` preflight, forwarded git's stderr for every non-128
failure. **When a fix is "stop forwarding X", its unit is the reply surface,
not the line the reporter happened to measure.**

The two halves overlap on the probes above, which is why **one test cannot
prove both** and the suite in `tests/ws-server-file-ops.test.js` isolates them
separately — the recurring mistake this document is about. Drop half 2 and the
two `HEAD:<path>` replies still differ from the DEFAULT reply, so the negative
control asserts equality with the no-base reply, not merely with each other.
Drop half 1 and the two replies become equal — the oracle closed by *scrubbing
the message* rather than by refusing to ask — so a second test forces a git
failure half 1 cannot pre-empt (a diff over the 2MB `maxBuffer`) and pins the
error string. Both mutations were run and both go red.

**And a mutation that reverts two changes at once cannot say which one the
tests were pinning.** "Half 1" was really two independent edits — dropping `:`
from the charset, and resolving with `rev-parse` — reverted together as a
unit, which went red and read as proof of both. The finer mutation says
otherwise: restore *only* the `rev-parse` bypass, leave the charset narrowed,
and the whole suite is **green**, because every probe in it is a `HEAD:<path>`
or an absolute path, and the charset alone already diverts those to the HEAD
fallback. The load-bearing half — the one the entry above argues *is* the
lesson — was the untested one, and a later "the charset already handles this"
cleanup would have deleted it against a green suite.

The observable that separates them is a base that passes the charset, names no
commit, and **does** name a file, which git then reads as a pathspec
(git 2.55.0):

```
git diff --name-only            -> file.txt, second.txt
git diff --name-only file.txt   -> file.txt          (exit 0, narrower reply)
```

Resolution refuses that question and falls back to the full HEAD diff; the
charset never sees it. A test pins the equality, and it goes red under the
bypass. **Mutate one edit at a time, and when a "half" turns out to be two
things, the mutation list grows to match.**

**The third gate then repeated the shape one layer along: its test asserted the
LOG LINE, and the log line is not the gate.** `MAX_DIFF_BASE_LENGTH` is two
pieces of code — a `log.warn` that reports an oversized `base`, and a
`rawBase.length <= MAX_DIFF_BASE_LENGTH &&` conjunct that keeps the value out
of both `rev-parse` argvs — and only the first is observable from a test that
reads the log. Delete the conjunct alone and the warn still fires, the reply is
still the HEAD fallback, and the suite is **green** with the bound gone.
Success and not-checking were the same observable *again*, one commit after the
entry above was written about it.

Nothing on the wire can separate them, because closing the oracle is precisely
what makes an oversized base and an unresolvable one indistinguishable, and
`createReaderOps` has no exec seam to watch the argv with (#7871). The probe
that works is one that is oversized **and** resolvable: `<ref>^0` names the
commit `<ref>` itself and *chains*, so a real branch padded with `^0`×130 is a
264-character revision made only of charset-allowed characters, carrying no
leading dash, that git resolves to a real non-HEAD commit (git 2.55.0). Over
the bound it must be indistinguishable from the HEAD fallback; without the
conjunct it resolves to `HEAD~1` and the reply changes. **When a guard both
logs and decides, a test that reads the log has pinned the logging.** And note
the honest cost the probe exposes: the bound *can* reject a legitimate
revision — "rejects nothing legitimate" is a statement about real-world ref
names, not about git's grammar.

And do not "harden" this by appending a `--` to the diff argv: that turns an
unresolvable base's error into `fatal: bad revision`, which the old
`unknown revision` recovery predicate missed — a *narrower* recovery wearing
the look of a fix. `rev-parse` removes the string-matching predicate entirely.

**The obvious fix does not work, and the issue itself proposed it.** Appending
a `--` separator — `['diff', diffBase, '--']` — is ineffective, because `--`
ends option parsing at *its own position* and `diffBase` precedes it:

```
git diff --stat --        still applies --stat
git diff --exit-code --   still exits 1
git diff -O/etc/nope --   still reads the orderfile
```

`--literal-pathspecs` (entry 12's fix) does not help either: it constrains the
*pathspec* language, and a revision is not a pathspec. Rejecting the leading
dash is the only thing that works here.

**Which fix applies is decided by whether a leading `-` is legitimate**, and
this is the part that is easy to get backwards. A git revision can never begin
with `-`, so rejection is right. A user's chat message legitimately can
("- first point"), so rejecting a prompt would break normal use — there, a
`--` separator is the fix, with every flag moved before it. `#7291`'s
`_spawnRemoteTask` needed the second treatment, not the first.

**But "use `--`" is not a rule either — it depends on the flag's arity, and
against a required-argument flag it is worse than doing nothing.** Measured
against commander 12.1.0 with a prompt of `--dangerously-skip-permissions`:

| `--remote` declared as | `['--remote', prompt]` | `['--remote', '--', prompt]` |
|---|---|---|
| boolean | **injects** | safe |
| `[name]` optional | **injects** | safe |
| `<name>` **required** | safe — swallowed as the flag's value | **injects** |

For a required-argument flag the `--` becomes the flag's own value, which frees
the prompt to be option-parsed. No single argv is correct under both arities,
so the caller must know which it faces: `detectFeatures` reads the advertised
arity and refuses the feature when it cannot use a separator safely. gemini-cli
is the third variant again — its `requiresArg` flags reject `--` outright, and
need `--flag=value`. The generalisation is that **the fix shape is a property
of the target CLI's parser and has to be measured per CLI**; a repo-wide "add
`--` everywhere" sweep would have broken two of the three.

**And the gate that was supposed to keep the prompt out of that argv reported
success without checking.** Feature detection was `help.includes('--remote')`,
a substring match. Measured against the installed CLI, whose help text carries
`--remote-control` and `--remote-control-session-name-prefix` and no `--remote`
at all:

```
help.includes('--remote')      -> true    (gate opens)
/--remote(?![\w-])/.test(help) -> false   (correct)
```

The existing test for this gate fed a help text containing no `--remote`
substring *at all*, so the naive check already answered it correctly. It passed
before and after the fix — the recurring test shape in this document: a case
the guard already handles proves nothing about the case it does not.

**The generalisation.** `execFile` with an array argv stops *shell* injection —
no shell ever sees the string — and it is easy to write a comment claiming that
covers injection generally. It does not stop *argument* injection: the spawned
program still runs its own option parser over that array. The two are different
classes with different fixes, and "we use execFile, not exec" is an answer to
only one of them.

**The sweep's remaining sites closed in `#7296`, and the Docker one adds a
variant worth naming: an allowlist constrains a value's PREFIX, never its
POSITION.** `create_environment`'s image reached a bare positional in
`docker run`, and `docker-image-allowlist.js` was the control — a header
claiming it "prevents the WS handler itself from being used as a privileged
pull primitive" over matching that is `pattern.endsWith('*')` →
`image.startsWith(prefix)`. That says nothing about whether the value will be
read as an image or as a FLAG: a catch-all pattern admits `--privileged`, and
an exact pattern launders it outright. The shipped default list was safe only
by accident of its prefixes — entry 13's shape again, a comment claiming more
than its code performs. The fix is the rejection (`isSafeArgvValue`, since an
image reference can never legitimately begin with `-`) with a `--` separator in
the argv as the belt. The other two sites — cloudflared's tunnel name and
`chroxy deploy`'s `known-good-ref` — are the two established shapes: a `--`
before the positional, and a reject. The ref's argv already carried a `--`,
*after* the ref, which is the inert case this entry measured.

Fix shape is still per-CLI and still measured, this time on the shipped
binaries, with probes that could not reach a daemon or an account (a dead
`DOCKER_HOST`, a nonexistent `--origincert`):

| probe | without `--` | with `--` |
|---|---|---|
| `docker 29.7.2 run … --help sleep infinity` | prints run's help | `--help` taken as the IMAGE |
| `cloudflared 2026.8.3 tunnel run … --help` | prints run's help | "error parsing tunnel ID" |
| `cloudflared tunnel create … --help` | prints create's help | consumed as the NAME |

A partial guard is how this class survives, so the cloudflared name is also
refused at the **writer** — the interactive `chroxy tunnel setup` prompt is the
only producer of `config.tunnelName`, and it now rejects anything that is not
`[A-Za-z0-9][A-Za-z0-9._-]*`. And the deploy ref's predicate moved into
`utils/argv-safety.js` (`isGitShaRef`) rather than being transcribed a second
time: the supervisor's rollback path already validated the same file, and a
second copy of a security regex is the drift this document is full of.

### 14. The quoting that stopped the wrong injection — `#7295`

Entry 13 closed with a generalisation: `execFile` with an array argv stops
*shell* injection, not *argument* injection. `#7295` is the same sentence with
one word swapped, in a subsystem that does use a shell.

The `Grep` built-in built its command as a bash string and quoted the
model-controlled pattern:

```js
const rgCmd = `rg ${ci} ${ln} --no-heading${globArg} ${shellQuote(pattern)} ${shellQuote(root)}`
```

`shellQuote` is a real defence and it works: bash consumes the quotes, so no
metacharacter in the pattern is ever interpreted. What it cannot do is change
what the quoted argv element *is*. `rg` then runs its own option parser over a
string that still begins with `-`, and rg has options that execute programs.
Measured against ripgrep 15.1.0, with a marker-writing script:

```
rg -i -n --no-heading '--pre=/tmp/pre.sh' <root>      rc=1, marker WRITTEN
rg -i -n --no-heading -e '--pre=/tmp/pre.sh' <root>   rc=1, marker absent
```

A second, quieter effect, and the two are **alternatives rather than a pair** —
which the first draft of this entry got wrong. `--pre=` self-terminates, so
`<root>` slides into the pattern slot and rg is left with zero paths. What
happens next is decided by the child's stdin, measured on the unfixed builder:

```
child stdin = 'ignore'  (what the host sink uses)  rc=1,    marker WRITTEN, no hang
child stdin = 'pipe', held open                    hangs,   marker absent
```

`/dev/null` is a chardev, so rg's `is_readable_stdin` heuristic returns false and
it falls back to searching `./` — executing the preprocessor without hanging.
Give it a pipe or a file and it blocks on stdin until EOF instead, and
`maskExit: true` cannot save that: the process never exits to have its code
masked. So the host sink (`bash-exec.js`, `stdio: ['ignore', …]`) gets the
EXECUTION, and the hang is what a caller with a piped stdin gets. Both are
tested; only one can happen per call.

**Why it was worse than an ordinary argv bug.** `Grep` is classified read-only
everywhere in the permission system — `SECRET_READ_FLOOR_TOOLS`,
`ACCEPT_EDITS_TOOLS`, `ELIGIBLE_TOOLS` — so it is auto-approved in `acceptEdits`
mode and can carry a standing auto-allow rule. `Bash` and `shell` are in
`NEVER_AUTO_ALLOW`, refused a whitelist as too dangerous. The bug reached the
`Bash` capability through the tool exempted for not having it.

**The guard was wired to one of two siblings.** `runGlob` — the function
immediately preceding `runGrep` in `byok-tool-executor.js` — validates its
pattern against `GLOB_PATTERN_SHELL_METACHARS` and says so in a comment. Two
adjacent functions, same file, same class of input, same kind of sink — one
checked, one not.

**But the cover the neighbour had would not have helped**, and saying "one
checked, one not" without that caveat reproduces entry 13's defect inside this
very entry. `GLOB_PATTERN_SHELL_METACHARS` is ``/[$`;|&><()\\\n\r]/`` — a
*shell*-metachar whitelist, guarding an interpolation that `buildGlobCommand`
deliberately leaves UNQUOTED so the shell expands the glob. Measured, it rejects
none of the exploit shapes:

```
--pre=/tmp/pre.sh  -> rejected? false
-Wall              -> rejected? false
--force            -> rejected? false
-f/etc/passwd      -> rejected? false
```

`runGrep` faced an *argv* problem behind `shellQuote`; its neighbour solved a
*shell* problem in front of a bare interpolation. Different classes, different
fixes. So what was missing was not the guard — it was the **question**. A
sibling with an explicit input check, sitting next to one with none, should have
prompted "what is `runGrep`'s pattern protected against?", and nobody asked.
That is the `#7262` cause seen from the other side: there a guard existed and
missed callers; here a guard existed on the neighbour and was never interrogated.

**The fix is `-e <pattern>`, not a leading-dash rejection.** `-Wall` and
`--force` are legitimate search patterns; rejecting them is a functional
regression, and on the unfixed builder `-Wall` was *already* one
(`rg: unrecognized flag -W`, exit 2). This is fix shape (3) in
`packages/server/src/utils/argv-safety.js` — bind the value to a named flag the
CLI declares as requiring an argument.

Shape (3) as written there prescribes the `=`-joined SINGLE-token form
(`--flag=<value>`), because gemini-cli's yargs `requiresArg` rejects the
two-token one. `rg` and `grep` accept the two-token `-e <pattern>` (measured
against ripgrep 15.1.0 and BSD grep: marker absent, rc=1; `-e '-Wall'` matches,
rc=0), so it is sufficient here — which is that section's own point, that the
form is a per-CLI question answered by measuring rather than assumed. Shape (2),
a `--` separator, also works (measured: rc=1, marker absent) — unlike `#7290`'s
revision slot, because the pattern *follows* the separator — but `-e` survives
future flag additions and needs no ordering argument.

**Two more slots the first fix walked past.** Binding the pattern left the
builder's OTHER interpolation, `root`, in a bare positional slot — the
adjacent-field shape, fixing the field in the report and not its neighbour. It
is not exploitable today (both callers hand over an absolute path, via
`safeResolveRoot` and `remapToContainerPath`), but the builder should not rest
on an invariant it neither states nor tests. Measured:

```
rg -e TODO    '--pre=/tmp/pre.sh'   rc=0, marker WRITTEN
rg -e TODO -- '--pre=/tmp/pre.sh'   rc=2, marker absent
```

And rg reads `RIPGREP_CONFIG_PATH` as flags — including `--pre`, reinstating
execution *around* the argv fix entirely. Not client-reachable here, but it is
also a live CORRECTNESS bug, which is the more useful half: a config containing
`--pre=/bin/echo` silently turns a matching search into `rc=1` no-match. Output
that gets machine-parsed must not depend on a developer's personal rg config.
`--no-config` closes both.

**What the test had to do.** `tests/built-in-tools/grep-argv-injection.test.js`
spawns the built command rather than asserting on its text, because a string
assertion is only as strong as the reviewer's model of rg's parser. Every test
was confirmed red on the unfixed builder first; the full mutant now kills 12 of
13 (the survivor is the armed positive control below, which deliberately does
not go through the builder). Each guard was then mutated alone: dropping `-e`
from the rg branch kills 5, from the `grep -r` fallback 3, dropping `--` before
the root 3, dropping `--no-config` 3.

**Three ways the tests were themselves false-safe, found by review.** All three
are this document's own catalogued causes, reproduced inside the change that
adds an entry to it:

- **A negative control with no positive control.** "The marker was not written"
  passes for free the moment the fixture stops taking effect. Demonstrated by
  reverting the fix *and* dropping the script to mode `0o644`: the vulnerability
  was live and the test went GREEN. The file now runs `--pre` as a genuine flag
  first and asserts the marker IS written, so an inert fixture fails loudly.
- **A skip that CI reads as a pass.** The three rg tests carried the whole
  execution proof and `t.skip`ped when ripgrep was absent — and no CI job
  installed it, which the Windows job's log proved in the literal form
  `ok 1 - … # SKIP ripgrep is not installed`. `node:test` counts a skip in
  `# tests` and not in `# fail`, so what CI actually enforced was the string
  assertion the file argues is insufficient. Now: a hard failure when
  `process.env.CI` is set, and a step that installs ripgrep.
- **An assertion whose name outran its code.** The permission-coupling test
  matched `-e '<pattern>'` against the whole `if … then rg …; else grep …; fi`
  string, so EITHER branch satisfied it; it stayed green under each
  single-branch mutant while that branch was fully exploitable. It now splits on
  `'; else '` and asserts per branch.

## The one that got me while writing this

A Maestro `repeat` was written with `maxRuns: 3`. `YamlRepeatCommand` has no
such field — `javap` shows `times`/`while`/`commands`/`label`/`optional`. The
flow was then run three times to verify the fix, each checked with:

```bash
maestro test … diff-comment.yaml 2>&1 | grep -c "FAILED"
# 0
```

Zero failures, three times. Except the flow never ran at all:

```
$ maestro test … /tmp/mr.yaml; echo "exit=$?"
Unknown Property: maxRuns at /tmp/mr.yaml:11:1
exit=1
$ maestro test … /tmp/mr.yaml 2>&1 | grep -c FAILED
0
```

Maestro **rejects** the unknown key and exits 1. But a parse error emits no
per-step `FAILED` lines, so `grep -c FAILED` reports `0` — indistinguishable
from a clean run. The verification was itself a false-safety guard: it could
report success while the thing it verified had not executed.

This is the highest-value entry in this document, for three reasons.

**The tool was not at fault.** Maestro did exactly the right thing — failed
loudly, at parse time, with the offending key and its line number. Every layer
worked except the one checking it.

**It happened to someone who had just written the rest of this page.** The rule
"check the exit code, not the output" is stated below and was still violated,
in the act of verifying a fix for this exact class. Knowing the pattern is not
protection.

**The wrong conclusion survived review.** From "the flow passed three times",
the mechanism was inferred to be *"unknown keys are silently ignored, so the
loop was unbounded"* — plausible, internally consistent, and wrong. It was
written into a PR description, a commit message that is now in `main`'s
history, and an earlier draft of this page, before a reviewer reproduced it and
found the opposite. A false-safety guard does not just hide a bug; it
manufactures a confident explanation for the wrong thing.

The generalisable rule: **`grep` on output is not a test result.** `grep`'s exit
status is its own, and absence of a failure string is not evidence of success —
a crash, a parse error, or a tool that never started all produce the same empty
match.

## Detection: mutation testing is the only reliable method

**Every one of these passed all existing tests.** Test suites, lint,
typecheck, and CI cannot find this class, because the guard's output is correct
— it is the guard's *coverage* that is wrong.

The check that works is one question:

> **Break the thing this guard protects. Does it go red?**

If you cannot make it fail, it is not a guard.

```bash
# 1. Baseline — the guard passes on good input
node scripts/verify-publish-artifacts.mjs; echo "exit=$?"   # want 0

# 2. Break the protected property (cp a backup first, never `git checkout --`,
#    which eats unrelated uncommitted work)
cp packages/protocol/package.json /tmp/backup.json
# …remove the `files` field…

# 3. The guard MUST fail, and the message must name the real problem
node scripts/verify-publish-artifacts.mjs; echo "exit=$?"   # want non-zero

# 4. Restore from the backup and confirm baseline again
cp /tmp/backup.json packages/protocol/package.json
```

Check the **exit code**, not just the output. A script that prints `FAIL` and
exits 0 is still a false-safety guard, and `cmd | grep -c FAIL` reports `grep`'s
status, not the script's — that mistake was made twice while writing these
fixes.

## Writing guards that cannot lie

**Derive the set; never hardcode it.** Read entry points from the manifest,
targets from the config, flows from the runner's own inventory. A hardcoded
list is correct exactly once (`#7192`, `#7197`).

**When the set genuinely cannot be derived, invert the list instead.** Some sets
have no manifest to read — the entry-point guard exists in three files that
cannot import one another, and nothing in the repo declares that. A list of
things to CHECK fails silently when it falls behind; a list of things EXEMPT
from a walk over everything fails loudly, because the walk hits the missing
entry and complains. Same data structure, opposite failure direction. `#7222`
kept its three copies identical by iterating a hardcoded list, and `#7235` added
the walk that says there are only three — the second is what makes the first's
list safe to hardcode, and both now read the same list so they cannot disagree
about which files they mean.

**Not-checkable must be an error, not a skip.** "I cannot verify this shape" and
"there is nothing to verify" are different outcomes. Conflating them is how
`#7195`, `#7210`, and `#7198` all read as success. Throw, and name what could
not be checked.

**Test the artifact, not the source.** Pack the tarball, install it into a
throwaway prefix, run it. The source tree resolves siblings through workspace
symlinks and never sees what a consumer sees (`#7189`).

**Prefer failing closed.** An unreachable base ref, an unresolvable path, a
missing argument — exit non-zero. `scripts/check-release-pr-subject.mjs` exits
`2` rather than passing when it cannot diff.

**Make "did not run" visibly different from "passed."** This is the hardest one
and the least solved here. `#7156` and `#7199`/`#7216` are open precisely
because a skipped job and a green job still look alike.

**Verify the mechanism you are relying on.** Before trusting an unknown flag,
an unfamiliar config key, or "this would fail loudly", confirm it — `--strict`
was checked against `--help` on the pinned version for exactly this reason.

## When reviewing a guard

1. Ask what it would take to make this pass while the protected property is
   broken. If there is an answer, that is the bug.
2. Look for hardcoded lists next to a set that can grow.
3. Look for `continue`, `.filter(Boolean)`, and `if (!x) return` on a path that
   means "could not check".
4. Ask whether it tests the source tree or the artifact that ships.
5. Ask what happens when its precondition is false — skip, or fail?

## Related

- `docs/release/npm-publish.md` — the publish runbook, and why the artifact
  gate exists
- `scripts/verify-publish-artifacts.mjs` — packs, installs, and runs; derives
  its entry points from the published manifests
- `scripts/check-release-pr-subject.mjs` — content-triggered, fails closed
- `packages/server/src/utils/is-entry-point.js` — the entry-point guard. It
  exists in three files that cannot import one another
  (`scripts/lib/entry-point-guard-copies.mjs` is the list, and says why). Three
  layers protect it, but only the first two protect the **guard itself** — the
  third protects **call sites**, an orthogonal problem: ① `scripts/__tests__/is-entry-point.test.mjs`
  fails if the three guard copies diverge (`#7222`); ② `packages/server/scripts/lint-entry-point-guard.mjs`
  walks the repo and fails if a fourth copy appears (`#7235`). Together, these
  ensure the three copies are identical. The two importable copies each have
  their own suite — `packages/server/tests/is-entry-point.test.js` and
  `scripts/__tests__/is-entry-point.test.mjs`; the sidecar's inline third copy
  is held only by the drift gate, since it cannot be imported to be tested.
  ③ **Call-site coverage** is a separate gate, and the set of call sites is
  not enumerated anywhere in the repo — `git grep -n "isEntryPoint("` is how
  to find the current one, since a hardcoded count here would go stale the
  next time a site is added or removed. As of this writing, most have a test
  asserting both directions (the guard gating execution when false, and
  permitting it when true): `scripts/gen-agents-md.mjs:79`,
  `scripts/compile-skill-targets.mjs:636` (`#7236`, closed by `#7251`),
  `scripts/lint-workflow-npm-env.mjs:367` and
  `scripts/lint-write-only-ctx-fields.mjs:2553` (both `#7236`), and the two
  server call sites, `packages/server/src/server-cli-child.js:179` and
  `packages/server/src/channels/chroxy-channel-server.js:241`
  (`#7254`, closed by `#7264`). Two remain uncovered: `scripts/lib/contributing-roster.mjs:126`
  (no tracking issue filed — every test that touches that module imports
  `parseRoster`/`parseExemptions` directly and never runs the script itself,
  even though `scripts/check-required-contexts.sh` does exactly that in CI),
  and the sidecar's own inlined guard in `packages/server/sidecar/agent.js` —
  the harder of the two, since the module cannot import the shared
  `isEntryPoint` function to begin with, so it has no exported guard to
  reuse a call-site helper against. A guard that reads `false` at any of
  these means the entry point never runs, the process exits 0, and nothing
  distinguishes that from a successful no-op.

### 15. The denylist for the neighbouring threat, mistaken for containment — `#7341`

**Entry 14 examined this exact guard and did not ask the symmetric question.** It
asked what `runGrep`'s pattern was protected against. The answer for `runGlob`'s
pattern turned out to be: nothing, for containment.

`Glob { pattern }` was validated only against `GLOB_PATTERN_SHELL_METACHARS` — a
*shell-injection* denylist. It permits `~`, `/` and `..`, so
`Glob {"pattern":"~/.ssh/*"}` returned the user's SSH private keys and
`{"pattern":"/etc/pass*"}` returned `/etc/passwd`, measured end-to-end through the
real dispatcher. The sibling field `path` was fully realpath-confined, one function
away. The permission floor could not catch it either: `PROTECTED_PATH_INPUT_FIELDS`
is `['file_path','path','notebook_path']`, and `pattern` is not a member — so the
tool read as *covered* while being an unrestricted read primitive that is
auto-approved in `acceptEdits`.

The shape: **a real defence against an adjacent class, sitting where containment
should be, with a comment that says it is validated.** Entry 14 is the same family
(#7295, shell quoting stopping the shell while the spawned program ran its own
option parser). Here it is one layer further out — the guard stops injection, and
injection was never how this tool leaked.

**Three things the fix taught, all of which cost a review round:**

1. *Predicting a shell is not winnable.* The first fix inspected the pattern to
   work out where it would expand. Six bypasses followed across two rounds:
   whitespace word-splitting, brace expansion, a glob matching the `..` entry,
   quote removal, a brace body with no top-level comma, and POSIX bracket
   sub-expressions. Every one is invisible in the pattern text and plainly visible
   in the **output**. Confining results needs no model of the shell.
2. *The more "correct" model was worse.* Replacing the regexes with a real brace
   expander and a glob-to-regex segment matcher produced **46 wrong answers out of
   515** enumerated bracket segments — and a denial of service: 4 KB of pattern
   backtracked for **12.9 seconds** of blocked event loop, returning `null`
   (accepted), on a tool callable in a loop. Deleting the model fixed both.
3. *A guard's own escape hatch needs a test.* `catch { return false }` in the
   confinement had no coverage — flipping it to `return true` passed all 341 tests.
   A second fail-closed `catch`, added in the same commit whose message boasted
   about testing the first, was also untested.

**And the test that was itself the defect.** A case written *specifically* as a
positive control against entry 11's deny-everything shape, and labelled
`(positive control)`, globbed `*/pass*` and asserted `esc/passwd` was absent — but
`fs.glob` does not descend a wildcard-matched symlinked directory, so that pattern
never yields `esc/passwd` under any implementation. It asserted the absence of
something that was never there and passed with the entire fix deleted. A negative
assertion needs a **precondition proving the dangerous thing is produced**, or it is
indistinguishable from a pattern that matched nothing.

**Guard against it:** when a field decides what a tool reads, confine what the tool
**returns**, not what it was asked for. And when auditing a floor, ask what the tool
reads — not which of its fields the list happens to scan.

### 16. The guard scoped to one file, and the value it could not spell — `#7386`

Two instances, one PR, both in the same guard.

**The file.** `ci-cache-key.test.js` enforced that setup-node's
`cache-dependency-path` is `**/package-lock.json` — the monorepo has lockfiles
below the root (three in all at the time, two since `#7324`), and the default
key is the root file alone, so a bare key means a dependency change under
`packages/` restores a stale cache. It read `ci.yml`
and nothing else. `maestro-nightly.yml` carried the bare key (found while fixing
`#7383`, not by this guard) and `release.yml` carried it **four times** — so a
*release* build could be cut from a stale cache, which is the worst place in the
repo for it. Cause #1 again, in its purest form: a guard whose roster is a
hardcoded list of one file, beside a directory that grows.

The fix is the same one that worked in `#7383`: **scope to the defect, not the
file.** Discovery is `readdir`, so a workflow that does not exist yet is covered.

**And the value it could not spell — found in review of that fix.** The reader
took `runs-on` as a single line. GitHub accepts two spellings of one label set:

```yaml
runs-on: [self-hosted, macOS, ARM64]   # flow — the value is on the line
runs-on:                               # block — the line holds NOTHING
  - self-hosted
```

The block form yielded the literal string `"runs-on:"`, so `/self-hosted/` never
matched and every self-hosted rule `continue`d past the job. A workflow pinned to
`[self-hosted, macOS, ARM64]` in block form while hardcoding `cache: npm` —
`#7383`'s defect verbatim — passed **all 14 tests green**. Reproduced before
fixing.

This is a variant worth naming on its own: **two spellings of identical config,
one of them invisible to the guard.** The repo happens to use only the flow form,
so no amount of scanning the real workflows could have revealed it — which is why
the reader now has unit tests driven by *synthetic* YAML. A guard that only ever
sees the inputs the repo currently produces is untested against the inputs it
exists to catch.

**Guard against it:** when a reader becomes shared infrastructure, test the
reader, with inputs the repo does not currently contain. A consumer's positive
control catches a reader that finds *nothing*; nothing catches a reader that
finds *most things*.

### 17. The mutation harness that accepted a hang as red — `#7340`

The guard here was fine. **The thing checking the guard was not** — and it is a
textbook instance of the shape at the top of this file, one level up: for the
harness, "the mutant was caught" and "the harness never found out" were the same
observable outcome.

The harness was a shell wrapper: apply a mutant, run `node --test`, and report.
Its verdict was one line.

```sh
if [ $rc -ne 0 ]; then echo "RED as required (exit $rc)"; else echo "STILL GREEN"; fi
```

`!= 0` is not "the guard caught it". It also covers **hung and killed**,
**crashed before the first test ran**, **out of memory**, and **wrong CLI flag**.
Every one of those prints `RED as required` and moves on, and a mutation pass is
precisely the situation where you have deliberately broken the tree — so the
run *failing to run* is not a remote possibility, it is a live one.

It fired here. Fifteen mutants were confirmed with that line. Two of them never
executed a single assertion: `node --test` ran past **two minutes with an empty
TAP stream** and had to be killed by hand. They were recorded as caught. The
guard's real states were **pass → green, fail → hang**, and nothing in that
mapping is a red build.

The mechanism, since it is a decent hazard in its own right: a failing
`assert.match(subject, re)` carries **the entire subject as the error's
`actual`**, and these guards match against multi-kilobyte source slices. The fix
is to collapse to a boolean *before* asserting, so the subject never rides on the
assertion —

```js
assert.match(branch, /authoritative: true/)          // fail → 124 KB of TAP
assert.ok(/authoritative: true/.test(branch), msg)   // fail → red, in ~0.3s
```

— and `assert.deepEqual(bigArrayOfPaths, [])` wants the same treatment: map to
the short field you actually care about first.

**The sweep landed in `#7401`, and it is now backed by a runtime cap.** Every
assertion whose subject was a large checked-in file was converted; the ~10 that
remain read a file the test itself just wrote and carry a note saying so. The
conversion is a LIST, though, and a list beside a growing set is the first
recurring cause on this page — so `scripts/lib/assert-match-payload-guard.mjs`
(installed from `packages/server/tests/_setup.mjs`) bounds the failure payload
for any site the list missed or that lands later. It never changes a verdict,
only how much of the subject rides along.

A static lint was written first and rejected on evidence: deciding "is this
subject large file text?" from the syntax proved unsound in BOTH directions —
tight enough to avoid false positives, it missed three real sites (a multi-line
`await readFile()`, a subject derived through `.split().filter().join()`, and a
call whose subject sat on the next line); loose enough to catch those, it went
from 26 hits to 61, mostly small in-test strings. That is worth remembering
before writing the next source-scanning guard: **a predicate that is not
soundly decidable from the syntax should not be enforced from the syntax.**

**Do not treat the wedge itself as an established mechanism.** Two reviewers
tried independently to reproduce it and could not: one from a standalone script
against a 101 KB subject (failed in ~1.2 s, emitting 124 KB of TAP), one by
reverting the fix in-tree and re-running the original mutant (exit 1 in 289 ms;
still 287 ms with every slice widened to the whole file and five simultaneous
failures). Both were node v22.22.3 / darwin-arm64. So whatever produced a
two-minute empty stream needs something neither reproduction had — `c8`, the
`assert-test-count.mjs` wrapper that spawns the runner and parses its stdout,
concurrent test processes, or something not yet identified.

What IS established: the wedge was observed three times in-tree, at 0.33 s once
the subject stopped riding on the assertion, and 124 KB of TAP for a one-line
assertion is a bad idea regardless of whether it hangs. Keep the style fix; treat
the cause as open.

And note that the uncertainty does not touch the entry. The harness defect stands
on its own — it was found by reading the harness, not by explaining the hang, and
it would have accepted a crash, an OOM or a bad CLI flag just as happily.

**Guard against it:** a mutation test is not finished when the suite stops being
green. **Check that it went red, with a legible message, and how long it took.**
Assert the shape of the failure — the expected test name in the output, a
non-empty TAP stream, a duration in the range a real failure takes — not merely
that the exit code was non-zero. The same applies to any wrapper that decides
pass/fail from an exit status alone: `cmd | grep -c FAIL` reporting `grep`'s
status is the identical defect one pipe further along, and it is already
catalogued above.

### 18. The guard falsified by the loop it was meant to interrupt — `#7399`

The dashboard's chat view has, and had for months, a correct-looking guard
against yanking a reader who has scrolled up to read history (`#4652` / AC3).
It classifies each `scroll` event and bails out of the auto-follow when the
viewport is no longer at the bottom:

```js
if (programmaticScrollRef.current && atBottom) return   // our own write — ignore
setUserScrolledUp(!atBottom)
```

Nothing is wrong with those two lines. They were never reached.

Twenty lines below sits a streaming re-pin loop that re-arms every frame for the
whole duration of a stream. Each tick writes `scrollTop = scrollHeight` and marks
the write programmatic until the *next* frame — so a loop that re-arms every
frame holds that flag **continuously**. And the position it restores is the
bottom. Both halves of `programmaticScrollRef.current && atBottom` are therefore
true for the entire stream, by construction, and every scroll event is discarded
as self-induced.

The second half is the part worth internalising, because the flag alone would
not have done it. `atBottom` is not "at the bottom" — it is "within 100px of the
bottom". A trackpad flick moves 10-40px per frame. So the user's gesture had to
clear 100px **in a single frame**, because the next tick threw away everything
they had gained. Two individually reasonable choices — a wide "still following"
band and a per-frame pin — composed into a guard whose precondition its
neighbour falsified sixty times a second.

**Tests could not see it, and neither could review.** The guard has unit tests
and they pass; they scroll up while idle, when no loop is running. Reviewers read
the two lines, which are correct in isolation. What was needed was to read them
*against* the effect twenty lines down — and the comment above that effect
actively discouraged it, ending with the claim that "a genuine user scroll-up
(`atBottom` false) is still honored" when `atBottom false` is precisely the state
the loop made unreachable. That is entry 13's shape (a comment describing a
stronger property than the code delivers) sitting on top of this one, and it is
why the bug survived a dogfooding report long enough to be filed against a
specific line number.

**What the fix had to change** is not the guard but the *evidence*: intent now
comes from the gesture (`wheel` / `touchmove` / key, direction-checked), which is
unambiguously the user whatever position the loop leaves behind. A position the
loop itself controls cannot be evidence about the user, and no amount of
threshold tuning changes that.

Two of the fix's own first-cut tests then repeated the original mistake at
one remove: they supplied *both* a gesture and a scroll event landing outside the
threshold, so the position path satisfied them and they passed with the gesture
handler unwired entirely. Mutation testing caught it. A test for a
gesture-derived guard must withhold every other source of evidence.

**Guard against it:** when a check reads shared mutable state, find every writer
of that state and ask what value it holds *while the check runs* — not what it
holds in the test. A flag set-and-cleared across frames is continuously set if
anything re-arms it per frame. And a threshold band is a precondition too: a
guard that needs N pixels of movement is unreachable if something else resets the
movement more often than the user can produce N.

**Epilogue (`#7405`).** The per-frame loop is gone: the pin now runs on content
change (a `ResizeObserver` on the rows plus a coalesced `MutationObserver` / `load`
net), which removes the continuously-held `programmaticScrollRef` this entry turns
on. The gesture-derived intent stays authoritative, and the pin re-reads the REF
when it runs, not when it was scheduled — pinned by a test that handles a wheel and
a row resize in one task, before React has re-rendered. When changing what *drives*
a write loop, change what its tests treat as the trigger too: a scroll shim that
grows `scrollHeight` with no DOM change models something a browser never does.

### 19. The test runner that reported fewer tests than it ran — `#7400`

Every other entry here is a guard inside the repo. This one is the *instrument*:
`--test-force-exit`, the flag the local test command carried for a year.

Same file, same command, five consecutive runs of `base-session.test.js`
(192 tests):

```
WITH --test-force-exit:   192 / 165 / 173 / 162 / 154   (every run `# fail 0`, exit 0)
WITHOUT:                  192 / 192 / 192               (exit 0)
```

Up to 38 tests missing from the summary, non-deterministically, with nothing in
the output saying so. And the tests were not skipped — a root `beforeEach`
appending one line per test to a side file recorded **all 192** on a run whose
summary said 168. What the flag drops is the *results*, on their way from the
child process to the runner: under the default process isolation the child
inherits the flag, `process.exit()`s the moment its own root test settles, and
whatever it had queued for the parent goes with it. Run the same file
in-process (`--experimental-test-isolation=none`) and the flag is harmless —
192, three times out of three.

**What makes it the worst instance in this catalogue** is not the size of the
drop, it is *what* it corrupts. This document's own answer to false safety is
mutation testing: break the thing, confirm the test goes red. Do that through a
runner that silently omits a fifth of its results and "the mutant survived" and
"the test that kills it never reported" become the same reading — the exact
equivalence the whole document is about, now sitting underneath the method used
to detect it.

Two things kept it invisible for a year, and both are entries in their own right:

- **The floor could not see a targeted run.** `assert-test-count.mjs` does floor
  the total — but only for the whole suite, in CI, which never passed the flag.
  The runs that carried the flag were the local, single-file ones, which have no
  floor at all.
- **The docblock said the flag was in use.** It had not been since `#6042`, and
  the stale sentence was load-bearing in the wrong direction: it is what
  re-derived, for the next reader, that typing the flag locally was normal and
  safe.

The honest limit of the damage: a *failing* test still turns the run red. A
deliberate failure planted mid-file and at the tail exited 1 on 14 of 14 runs,
truncated or not, because the child's non-zero exit reaches the parent whatever
happened to its output. So RED was always trustworthy. It is GREEN that was
worth less than it looked — which is the shape of every entry above.

**The fix is refusal, not a louder green.** `scripts/lib/no-test-force-exit.mjs`
is installed in every package that runs `node --test` — server and claude-hooks
call it from `tests/_setup.mjs`, protocol and design-tokens `--import` the hook
next door — so every file fails before a single test in it executes. (`--import` loads in the per-file children, not in the
runner parent — measured — so the red comes from the files, and the exit code is
what to trust.) Nothing needed the flag any more: the leaked handles it papered over
were fixed in `#6027`/`#6042`, all eight files on that leak map now exit on
their own, and the flag buys no wall clock (byok-session 66.5s → 63.9s,
byok-mcp-client 74.9s → 74.9s). A file that hangs after its summary is a leaked
handle to tear down — the same leak CI will hit, which force-exiting locally
hides.

**Its own tests nearly repeated the pattern.** The call-site tests spawn a real
`node --test` from inside a test, and a child that inherits `NODE_TEST_CONTEXT`
refuses to run files at all — exits 0, reports nothing. The refusal cases would
have been satisfied by a child that never ran, for a reason having nothing to do
with the guard. The positive control is what named it: the same spawn without
the flag has to go green *with the probe reported*, and it did not.

The Windows job then produced the same shape a second time, from a different
cause: `--import` takes a module *specifier*, so the absolute path
`A:\runners\...\_setup.mjs` parses as protocol `a:` and node refuses to load it
(`ERR_UNSUPPORTED_ESM_URL_SCHEME`). Every child died before running anything —
and "refuses before the probe runs" passed, because a child that never loads
satisfies a negative assertion perfectly. The control failed, as it should have.
Twice in one change, a negative assertion was satisfied by a child that did
nothing; the fix is `pathToFileURL()`, and a case pinning the specifier's shape
so the next occurrence is caught on Linux instead of only on Windows.

**Guard against it:** a green that comes from the tooling is still a green you
have to earn. When a run reports a count, pin the count — and when a comment
tells you which flags a command carries, check the command. Both halves here
were readable in ten seconds by anyone who thought to look.
### 20. Two guards pinned at the source text, not the behaviour — `#7374`

Both guards were **honest** about being source-level greps, and both were still
bypassable. That is the point of this entry: "it says it is a source grep" is a
disclosure, not a defence, and the residual belongs here rather than in a
comment that only the next editor of that file will read.

**The reaper nobody proved was called.** `cli-permission-mode-sidecar.test.js`
asserted that `server-cli.js` contained `sweepStaleSinkDirs(log)` inside an
anchored `import(...)` slice, and its docstring claimed the anchoring meant the
assertion "cannot be satisfied by the explanatory comment beside it". Two
mutants said otherwise, both **GREEN**:

- wrap the whole boot block in `if (process.env.__NEVER_SET__) { … }`
- replace the call with `.then(({CliSession}) => void CliSession)` and put the
  expected string in a comment *inside* the anchored window

Entry 1 verbatim: a source grep cannot tell a call reached at boot from the same
characters behind a false condition, and anchoring only excludes comments
*outside* the window it happens to choose.

**The allowlist that was not the only way in.** The same file asserted that
`FORWARDED_ENV_KEYS` in `docker-session.js` does not contain
`CHROXY_PERMISSION_MODE_FILE` — a host path that names nothing inside the
container. Adding the key to the array went red, which is why the guard felt
solid. But pushing `dockerArgs.push('--env', 'CHROXY_PERMISSION_MODE_FILE=…')`
*outside* the allowlist loop stayed **GREEN**, and two explicit single-key
pushes already sit immediately below that loop. The guard pinned one syntactic
route into `dockerArgs`, not the property.

**The fix, in both cases, was to make the work observable rather than to write a
cleverer grep.** The boot block moved into `sweep-stale-provider-dirs.js` with
injectable loaders, so tests RUN it; all three of its mutants now die.
`DockerSession` gained a one-line `_spawnDocker` seam so a test can capture the
argv the real `_spawnPersistentProcess` actually builds; the outside-the-loop
mutant fails 2 tests there and **0** against the old grep — the two were run
side by side under the same mutant to confirm it.

The negative assertion also needed a positive control it did not have: the child
env emits `CHROXY_PERMISSION_MODE_FILE` as `''` when no sidecar exists, so
"the key is absent from argv" would have passed on a session that never had a
path to leak. The behavioural test sets a real host path first and asserts an
allowlisted key *does* get forwarded, so the machinery is proven to have run.

**What is still source-level, stated plainly:** that `server-cli.js` calls
`sweepStaleProviderDirs(log)` at boot. Short of booting the daemon nothing
distinguishes that call from the same characters behind a false condition.

**And the first version of that residual grep was itself bypassable**, which is
the part worth keeping. It read `/^\s*sweepStaleProviderDirs\(log\)/m` and its
comment claimed "line-anchored, so a mention inside a comment does not count".
`\s` matches newlines. Review deleted the real call, left
`/*\nsweepStaleProviderDirs(log)\n*/` in its place, and got **20/20 green** —
the boot sweep gone and the guard satisfied. It rejected `//` and ` * ` lines
only, which is exactly what made it look anchored. It now strips block comments
first and matches with `[ \t]`, and the bypass goes red.

That is causes #7290/#7291 — a guard whose comment describes a stronger check
than its code performs — occurring *inside the entry written to catalogue them*,
in the same change, by someone who had just read them. Treat "line-anchored" as
a claim to test, not a property to assert: `\s`, `.` under `/s`, and any
`[\s\S]` window all cross line boundaries.

**Guard against it:** when a guard's subject is "does this code RUN", extract
the body until a test can call it. A grep answers "do these characters exist",
which is a different question, and the gap between them is exactly where these
two lived.

### 21. The coverage test that derived its expectation from its subject — `#7424`

`notification-prefs.js` carries an explicit contract in its header: `ALL_CATEGORIES`
**"MUST stay in sync with the keys of `RATE_LIMITS` in `push.js`"**, followed by
"the schema-coverage test asserts every category has a default." A test with
that name existed:

```js
it('enumerates every RATE_LIMITS category', () => {
  for (const cat of ALL_CATEGORIES) {
    assert.equal(typeof CATEGORY_DEFAULTS[cat], 'boolean', `missing default for ${cat}`)
  }
})
```

It never imported `push.js`. And `CATEGORY_DEFAULTS` is *built from* the list it
iterates —

```js
export const CATEGORY_DEFAULTS = Object.freeze(
  Object.fromEntries(ALL_CATEGORIES.map((c) => [c, true]))
)
```

— so the assertion is `Object.fromEntries(xs)[x] !== undefined` for `x` drawn
from `xs`. It cannot fail. Deleting `RATE_LIMITS` outright would not have
failed it; nor would deleting the entire body of `push.js`. Eight categories
were added between #4541 and #7424 (`session_online`, `session_offline`,
`session_activity`, `billing_warning`, `mailbox`, …), each touching both files,
and the "parity test" was green for all of them because it was never comparing
the two lists in the first place.

Both directions of the real drift have consequences, and neither is loud:

- a `RATE_LIMITS` key missing from `ALL_CATEGORIES` is a push the per-category
  UI **cannot mute** — `sanitizeCategoryMap` strips it as unknown, so the toggle
  silently does nothing (this is why #5432's review added the external-session
  categories by hand);
- a category missing from `RATE_LIMITS` silently inherits `send()`'s
  `?? 30_000` fallback, so a category documented as "immediate" is quietly
  throttled to once per 30 seconds.

**The distinguishing feature is that the expectation was *derived* rather than
independent.** Entry 3 ("the list that stopped growing") is a hardcoded list
beside a growing set — visibly stale once you look. This one looks *better* than
a hardcoded list: it iterates, so it appears to adapt. What it adapts to is
itself. `RATE_LIMITS` is now exported and the two rosters are compared with a
single `deepEqual` on both sorted key sets, which dies on either direction;
deleting the new category from `ALL_CATEGORIES` fails it, and so does deleting
the corresponding `RATE_LIMITS` entry.

**Guard against it:** when a test asserts that two things agree, read what it
imports. If the expected value and the actual value can be traced back to the
same expression, the test has one input and proves nothing about agreement. The
question to ask of any coverage or parity test is not "does it iterate the right
list" but **"which file would I have to break for this to go red?"** — and if
the answer is "the one it iterates", the other file is unguarded.

### 22. The merge gate whose check names matched nothing — `#7503`

`/batch-merge` is the skill that merges a queue of reviewed PRs unattended. Its
Step 2a was the CI gate, and it read:

```bash
REQUIRED_CHECKS=("Run Tests" "Validate Project")
CHECKS=$(gh pr checks ${PR_NUM} --json name,state)
```

followed by the prose "All required checks must be `SUCCESS` or `SKIPPED`."
Neither name exists in this repo — not in CONTRIBUTING.md's roster of 13
required contexts, not as any `name:` in `ci.yml`. They are leftovers from the
registry template's original repo.

Walking the shipped fence against a captured `gh pr checks --json name,state`
payload from PR #7530 (23 real contexts) makes the arithmetic explicit: the
filter selects **zero rows**, so "no required check is failing" is true by
construction. The same verdict comes back on a payload with
`Server Tests=FAILURE` in it. The gate said PASS on all three fixtures — green,
red, and one with a required context deleted entirely.

Two things make this worse than a stale constant. First, the *neighbouring*
expression is correct: Phase 1's pre-flight counts non-green checks across the
whole payload — but it is explicitly labelled informational and does not block,
so the honest check is the one that cannot stop a merge. Second, truing the
names up would have fixed only half of it. `filter by name, then check states`
still passes when the filter matches nothing, so a **renamed `ci.yml` job**
(the `#7191` family) produces the identical false green: verified by running the
old shape with the *real* names against a payload with `Server Tests` removed —
`rows-matched=1` of 2, `non-green=0`, PASS.

The roster is now derived from `scripts/lib/contributing-roster.mjs` — the one
parse of CONTRIBUTING.md that `contributing-required-checks.test.js` pins
against `ci.yml` and `check-required-contexts.sh` diffs against live branch
protection — and a required context ABSENT from the payload is classified
`MISSING` and blocks. Re-run against the same three fixtures: PASS / BLOCK
(`Server Tests=FAILURE`) / BLOCK (`Server Tests=MISSING`). Feeding the old
phantom `Run Tests` back in through the roster now yields
`Run Tests=MISSING` → BLOCK, where before it yielded PASS.

**And the first fix put it back, one layer down.** The replacement classified
the payload with an external `jq`, checked `node`'s exit status and the
payload's emptiness — and not `jq`'s. `BLOCKERS=$(jq ... )` yields the empty
string when `jq` is missing or the input will not parse, against a rule that
read "an empty `BLOCKERS` is the only pass". Review reproduced it four ways:
with `jq` unavailable the gate returned PASS on a payload carrying
`Server Tests=FAILURE`, and with `jq` present but the response non-JSON it
returned PASS again. macOS ships no `jq`, and every other extraction in the same
playbook already used `gh --jq` — gh's built-in gojq, no external binary — so
the dependency arrived *with the fix*. The extraction now goes through `gh --jq`
like its siblings and the comparison is pure shell, which removes the third
binary rather than guarding it; the pass is a positive signal (a count of
contexts actually classified) instead of an empty list.

**`MISSING` is not automatically terminal, either.** "Nothing produced this
context, so waiting cannot help" is true for a renamed job and false for the
window in which a run does not yet exist — and this repo has that instance:
on PR #7023 a run wedged on an offline runner never freed its concurrency
group, the next push created **zero** runs, and every tool rendered the absence
as "pending" (`ci-run-absent-reads-as-pending`). The operator guidance now
re-polls once and asserts a run exists for the head SHA before calling it, and
marks the PR `Skipped` rather than aborting the batch.

**Guard against it:** a filter-then-assert gate has two failure modes, and the
loud one is the states. Ask what the gate does when the filter matches **zero
rows**, and make that answer BLOCK. Then ask where the filter's terms came
from — if they were typed into the file rather than derived from the thing they
describe, they are already drifting. Then ask the same question of every tool
the gate shells out to: if that tool failing produces the same output as
"nothing to report", the gate is fail-open no matter how good its logic is.

### 23. The suite that ran in no workflow — `#7504`

`scripts/__tests__/merge-updater-feeds.test.sh` was mode 100755, passed 14
assertions, and appeared in **no workflow step** for its entire life. Its
subject is not incidental: `release.yml`'s `github-release` job runs
`scripts/merge-updater-feeds.mjs` to fold the per-platform Tauri updater feeds
into the single `latest.json` the auto-updater serves, so a regression there
breaks updates for installed desktop clients and surfaces only after a release.
This is the plainest form of the whole class — a test that never runs and a
passing test emit the same signal — and it is the one that needs no cleverness
to produce.

The cause is structural rather than an oversight: `scripts-tests` names each
suite in its own hand-written step, which is entry 3's hardcoded list beside a
growing directory. Registering the orphan alone would leave the next one exactly
as invisible, so `ci-scripts-tests-registration.test.js` now quantifies over the
FILESYSTEM — every suite CI can only invoke by name must be named by some
workflow step.

That guard's first version claimed to match "against step bodies with comments
stripped", because ci.yml discusses these files by name and a guard that reads
prose as configuration is satisfiable by prose. It was satisfiable by prose
anyway, and its subject was one directory wide. **See entry 27** — the fix for
this entry is itself the next entry in this catalogue.

Found alongside it: **nothing in `.github/` had ever parsed a shell script.**
Every tracked `*.sh` file is invoked from a workflow step, a git hook or by
hand; none is imported by a test suite, so a syntax error in one ships green and
is discovered by the next person to run it. A `bash -n` step now
covers them — inline in that step until **entry 31** moved the loop into
`scripts/parse-check-shell.sh`, because inline in CI config nothing could run it
— enumerated by `git ls-files -z '*.sh'` rather than a glob typed
into CI config — the pathspec is the property, and narrowing it to `scripts/*.sh`
drops packages/server/scripts/, packages/desktop/scripts/ and
packages/app/.maestro/scripts/ while staying green — 13 of the 30 files present
when that was measured. The step
fails **closed** below a floor of 20 files, because a `for f in glob` loop over
an unmatched glob iterates zero times and exits 0. It is parse-level and claims
no more: `bash -n` reports syntax errors without executing anything, and catches
none of the semantic class (unset variables, word splitting, quoting) that
shellcheck covers — adopting shellcheck across 30 files is a separate decision
with a real baseline behind it.

**Guard against it:** when you add a test file, the question is not "does it
pass" but "which job runs it, and have I seen that job's log?" For a directory
of them, put the answer in a guard that reads the directory, because the step
list in CI config is a hand-maintained roster and rosters stop growing.

### 24. The rule that recovered its bucket for half the members — `#7537`

`scripts/lint-write-only-ctx-fields.mjs` fails module-level state that is
written and never read. Its `module-bindings` target ran into a problem the
author saw and solved: a `const` binding cannot be reassigned, so with only
`=`, `++` and `delete` as write shapes, **every `const` in the roster has zero
writes by construction** and can never reach the failure bucket — clean, on
state the lint structurally cannot judge. The fix (#7467, PR #7530) was a
MUTATOR rule: `m.set(k, v);`, `m.clear();`, `arr.push(x);` at statement
position count as writes.

That rule is correct, and it recovered the bucket for containers mutated by a
METHOD CALL. It did not recover it for the other in-place mutation shape:

```ts
const o: Record<string, number> = {};
o[k] = v;      // classified as a READ of `o`
o.field = v;   // classified as a READ of `o`
```

`isWriteAt()` tested its assignment regex against the text immediately
following the identifier, which for these starts with `[` or `.`, so the `=`
was never seen. Every mutation contributed a READ — so a `const` object or
`Record` could only ever be reported **clean**, which is the exact property the
mutator rule had been added to eliminate, surviving for a different mutation
shape. Mode: *checked a subset* — but the subset is a shape of syntax, not a
hardcoded list, which is why reading the rule cannot reveal it. 34 of the 78
roster members were `const` with zero writes at the time.

The live instance, on the real file: `gitOneshotTimers`
(`packages/dashboard/src/store/connection.ts`) had six references, four of them
`gitOneshotTimers[key] = …`, and reported **6 reads / 0 writes**. Replacing its
two genuine readers with locals — the #7421 regression verbatim, a guard
deleted and its writes left behind — left the lint at `4r 0w`, no error, no
warning, **exit 0**. It reports `2r/4w` now, and that same mutation exits 1 and
names all four write sites.

What makes this entry worth reading is that **the gap was documented before it
was fixed**. PR #7530's review pinned both shapes as deliberate READs, in a test
whose comment said in as many words that widening the rule would turn the pin
red and that the header must be updated with it. When #7537 landed, exactly
those two pins went red and nothing else did — running the old suite against the
new classifier failed 2 of 125, both of them the pins. That is what a documented
limit is for: a written-down gap costs one comment and turns the next change
into a *conversation with the pin*, where an undocumented one is rediscovered by
someone auditing a green run.

**Guard against it:** when you add a rule because a class of subject was
otherwise unfailable, the question is not "does the rule work" but **"which
members of that class does it reach, and what do the rest look like?"** Count
them. `const` bindings with zero writes was a number the lint could already
print; nobody had asked it. And when the answer is "not all of them", pin the
remainder as an explicit decision — a limit that cannot change silently is worth
more than a limit that does not exist.

**Addendum — it had a third spelling, and the pin caught that too (`#7553`,
`#7554`).** The fix above taught `isWriteAt` to step over one accessor before
testing the ASSIGNMENT operator. The INCREMENT test one line above it kept
reading the unstepped text, so `o[k] = v`, `o[k] += 1` and `++o[k]` were writes
while **`o[k]++` was a read** — one mutation, three spellings, two
classifications, and a `const counts: Record<string, number> = {}` mutated only
by `counts[k]++` still unfailable by construction. Same rule, same function, one
operator over. PR #7548's review pinned all four spellings at their then-current
answers with the same instruction attached, and #7553 turned exactly the two
`read` rows red and nothing else — the arrangement paying off a **second** time,
which is the argument for it. The fix routes both operators through one shared
scan (`accessorStepEnd`) rather than a second bracket matcher, because a second
hand-written copy is how the first gap survived being fixed.

`#7554` is the neighbouring cause on the same rule: statement position was
decided by `STATEMENT_BOUNDARY`, five hardcoded characters, and #7537 had just
routed a **second** predicate through it — a hardcoded set beside a growing set
of *callers*. It lost in-place writes in a semicolon-free module (the character
before the statement is whatever ended the previous expression) and after a
braceless `else`. What made that one tractable was **counting before choosing**:
a sweep of every in-place-shaped reference on both rosters returned exactly two
misses, and each candidate widening was measured against all ~950 classified
references before adoption. The keyword arm (`else`, `do`) is closed by the
grammar and moved one reference; the ASI arm restricted to characters that close
a primary expression moved one; the identifier arm — which would need a
hand-maintained list of TypeScript's operator keywords, cause #1 in this
document — moved **zero**, and was refused and pinned as a residual on that
evidence rather than on taste.

**And the review of that PR found the failure mode this document is about,
three times, in the fix itself.** All three ran in the ACCUSE direction — a read
filed as a write — which every other gap in the lint is careful not to do. (a)
`INCDEC_AHEAD` used `\s*`, so it crossed a line terminator; but postfix `++` is
a RESTRICTED PRODUCTION, so `o[k]` ⏎ `++x` is two statements and `o[k]` is a
read. The new rule filed it as a write, and the defect was in the *shared*
regex, so the bare form `n` ⏎ `++x` had been wrong since long before. (b) The
`.`-lookback that keeps `o.else` a member access only fired when the dot sat
hard against the keyword, so `o.` ⏎ `else` *and* `o. else` invented a statement
boundary. (c) Sharpest, and the reason it belongs here rather than in a
changelog: adding `/` to the ASI character set **passed all 243 tests and moved
zero references in the tree**, while flipping `const a = b /` ⏎ `m.delete(k)` —
one division spanning two lines — from read to write. A guard's *exclusions*
were unpinned, so the set was free to grow into a false accusation with nothing
to stop it. The lesson generalises past this lint: when a rule is a membership
test, pin **what is not in the set**, because that is the half a passing suite
cannot see. The set is now pinned in both directions, 26 characters, and a
`SURVIVED` mutant on the line-terminator class was answered by naming its
differing inputs (`\r`, `\u2028`, `\u2029`) rather than by deleting the
refinement.

### 25. The safety gate whose precondition nothing could ever set — `#7552`

`EnvironmentPanel.tsx` gates the Destroy button on the environment's session
count:

```tsx
disabled={env.sessions.length > 0}
title={env.sessions.length > 0 ? 'Disconnect all sessions first' : 'Destroy environment'}
```

`EnvironmentInfo.sessions` was declared, persisted to `environments.json`, typed
on the dashboard's `ConnectionState`, and carried by the `environment_list` wire
schema. **Nothing ever put a session id in it.** Its only writers —
`EnvironmentManager.addSession` / `removeSession` — had zero production callers;
the only call sites in the repo were five lines of
`tests/environment-manager.test.js`. Everything else only emptied it (`sessions: []`
at creation, `env.sessions = []` on boot reconnect).

So the tag was `[]` at runtime, permanently, `length > 0` was false forever, and
the button was **always enabled** — including for an environment with live
sessions running inside it, which is the one case the guard was written for.
Mode: *never ran*, and this is its UI form: no job, no exit code, nothing to be
green. The signal was a control that renders exactly as it would if it had
checked and approved.

Two things made it survive. The guard's own display was consistent with itself —
"0 connected" beside an enabled Destroy button is not a contradiction, it is
what an empty environment looks like — so no screenshot, no manual pass and no
component test could distinguish "no sessions" from "cannot see sessions".
And every test that existed *did* exercise the writers: `addSession` had five
callers, all in a test file, which is enough to make a coverage report and a
`grep` for the method both look healthy. The evidence that the surface was alive
was manufactured by the tests written to check it.

It was caught, finally, by a classification: #7551 needed to say why the
dashboard does not prune `environments` on session death, and its first draft
invented a mechanism to justify it ("`environment_list` replaces the whole array
on every change, so the server is the authority"). Review checked the four emit
sites, found none on session lifecycle, and the search for the real reason found
the dead surface instead. A field nothing writes is an invitation to reason
about behaviour that does not exist, and someone eventually accepts it.

The fix (#7552) wired the association that already existed — `create_session`
takes an `environmentId` and resolves the container from it — attaching in
`SessionManager.createSession` and detaching in `_cleanupSessionMaps`, the sole
funnel out of `_sessions`, plus `destroyAll()`. The detach placement is the
load-bearing choice: hanging it off the `session_destroyed` EVENT would have
missed `_handleAsyncStartFailure`'s restore-rebind branch, which leaves
`_sessions` and emits `session_restore_failed` instead — and a missed detach is
the *inverse* false safety, a stale id that disables the button forever and
makes the environment undestroyable.

**Guard against it:** a guard that reads a *field* is only as alive as the
field's writers, and "the type declares it" is not a writer. When a check's
precondition comes from data rather than from a computation, ask who writes that
data **in production** — and answer it with a grep that excludes tests, because
a surface kept alive exclusively by its own tests presents every symptom of a
healthy one. The generalisation of "prove the guard can fail" for data-driven
guards is: **construct the state the guard is supposed to refuse, through the
production path, and watch it refuse.** Setting the field by hand in a test
proves the branch, not the wiring.

### 26. The guard that only one client honoured — `#7562`, `#7561`

Entry 25 fixed the Destroy button's precondition. It did not make the button
**authoritative**, and nobody checked whether anything else needed to be.

`EnvironmentPanel.tsx` disables Destroy while `env.sessions.length > 0`. Two
server paths never looked at `env.sessions` at all:

- `destroy_environment` (`feature-handlers.js`) → `EnvironmentManager.destroy()`
- `containers_action` with `action: 'destroy'` (`control-room-handlers.js`) →
  the same call, from a surface with **no UI guard whatsoever**

and `EnvironmentManager.destroy()` — the one function both reach — had no check
either. So a stale dashboard tab, a script, or the Control Room's own container
controls could `docker rm -f` the container while sessions were running inside
it. (Not the mobile app — it can create a session INTO an environment but ships
no destroy surface. Naming it here in an earlier draft was the ordinary way an
impact claim inflates: the reachable-caller set is the one you can enumerate in
the code, not the one that sounds complete.) Measured on both paths before the fix: `environment_destroyed`
/ `containers_action_ack status:"destroyed"` returned, `docker rm -f` ran, and the
session was **still live in `SessionManager._sessions`** — pointing at a container
that no longer existed.

Mode: *ran, and was bypassable*. This is the sibling of entry 25 rather than a
repeat of it. There the guard's precondition could never be true; here the
precondition works perfectly and the guard is simply not in the path of most
callers. Both present identically from the dashboard — the operator clicks
Destroy, it is disabled, the system looks protected — because the only client
that can *observe* the guard is the only client that *has* it.

What kept it invisible is that the fix for entry 25 made the button start working,
which is exactly the moment a reviewer stops asking about it. A guard that just
went from broken to functional reads as *finished*.

The related persistence half (`#7561`) is why the obvious lenient answer was not
available. "Detach the sessions and let them keep running" sounds like the kind
answer until you check what a detached `docker-sdk` session does: it was
persisting `provider: 'docker-sdk'` with **no** `containerId`, and
`DockerSdkSession`'s constructor reads that absence as `_containerOwned = true`,
so `start()` launches a **fresh default `node:22-slim` container** with the cwd
bind-mounted. Not an escape to the host — an escape from the containment the
operator *configured* (image, devcontainer mounts, sanitised env, resource
limits), reported as a successful restore. So the lenient branch was not lenient,
it was a silent downgrade, and the policy had to be refuse-or-destroy-cleanly.

**Guard against it:** when you fix a guard, ask **who else can perform the
guarded action** before you call it done — enumerate the callers of the operation,
not the renderers of the control. A client-side check is an affordance; only the
server-side one is a guard. And put the server-side check at the **single**
chokepoint every caller reaches (here `EnvironmentManager.destroy()`), because a
copy per handler is how `containers_action` came to have none: the second caller
was written after the first check and never learned about it. When an operator
override is genuinely wanted, make it an **explicit field on the request**
(`force: true`, strictly boolean) rather than a property of which handler the
client happened to reach — an override you cannot see in the message is one you
cannot audit, and one nobody can tell apart from a client that did not know.

### 27. The anti-orphan guard that was satisfiable by a step doing nothing — `#7637`

Entry 23 closed with "put the answer in a guard that reads the directory". The
guard that advice produced —
`packages/server/tests/ci-scripts-tests-registration.test.js` — read the
directory correctly and then answered the wrong question, in the direction that
lets a real orphan through. Both halves were found by review, and both were live
on `main`.

**It read the whole step, not the command.** The rule matched
`code(step).join('\n')` — every line of a step block bar whole-line comments.
Two shapes were reproduced against the real tree, each with the
release-critical suite running in no step, each **green**:

```yaml
- name: Run scripts/__tests__/merge-updater-feeds.test.sh tests
  run: true

- name: Run merge-updater-feeds.mjs tests
  run: true  # was bash scripts/__tests__/merge-updater-feeds.test.sh
```

The second is the realistic regression — a `run:` is deleted and the
explanatory comment above or beside it survives — and `code()` structurally
cannot catch it, because it drops whole-line comments and that is a trailing
one. The rule's own comment said it matched step bodies "with comments
stripped", because "a guard that reads prose as configuration is satisfiable by
prose" — *while being satisfiable by prose*: entry 13's shape, produced inside
the catalogue that names it.

The sharper accessor did not exist when the guard was written, and the dates
matter because they change the lesson. The guard landed **2026-08-30** in
`#7540` against a reader that exported only `code()`. `stepRun()` — which
reproduces YAML's reading of `run:` and yields only the shell the runner is
handed — arrived **2026-09-04** in `#7633`, for a different guard, five days
later. Nothing went back. So this is not "the right tool was on the shelf and
went unused"; it is that **adding a sharper tool to a shared module leaves every
existing consumer on the blunt one**, silently, and no lint compares the two.

And `stepRun()` alone was not enough. It hands back a BLOCK scalar verbatim, on
purpose, because a `#` inside one is a shell comment belonging to the script. So

```yaml
run: |
  # bash scripts/__tests__/merge-updater-feeds.test.sh
  echo "temporarily skipped"
```

still read as wired — the same regression in the other YAML spelling, missed by
the entire first mutation suite because every case in it mutated a plain scalar.
Two spellings of identical config must not disagree. Nor was "an interpreter
before the name" what the code did: it asked whether one appeared *anywhere
earlier on the line*, so `chmod +x ./x.test.sh` and `node --version && echo "see
x.test.sh"` were invocations. Entry 13's shape three times in one function, in a
fix written for entry 13 — which is the honest measure of how hard the safe
direction is to hold.

**It looked in one directory.** The subject was `readdir` over
`scripts/__tests__/`, so `packages/desktop/scripts/verify-entitlements.test.sh`
— wired only by name, one directory over — was exactly as exposed as
merge-updater-feeds had been. Widening it needed a measurement, not a
generalisation: the tempting rule "a `*.test.mjs` under `packages/` is
discovered by that package's runner" is true of **two** of this repo's eight
packages. Six cannot discover a `.mjs` at all — server and claude-hooks pin
`./tests/**/*.test.js`, protocol pins `tests/*.test.js`, dashboard's vitest
include is `src/**/*.test.{ts,tsx}`, app's jest default `testMatch` is
`[jt]s?(x)`, and desktop has no `test` script whatsoever. Stated as a property
of "packages" rather than of two specific runner configurations, that exclusion
would have been a **hole with a template already sitting in the tree**, beside
nine server lint scripts whose golden suites are the obvious thing to mirror.

The one real exemption is now a table carrying the package's exact `test`
script and the measurement behind it, asserted EQUAL to reality on every run —
so the runner changing is what the guard *reports*, not what it hides — plus a
check that the exempt tree still contains a file the exemption does work for. A
roster line no evidence can contradict is how a roster rots.

**Guard against it:** a guard is two questions, and passing the first is not
passing the second. *What set does it quantify over* — and does that set come
from the filesystem or from a roster? *What text does it match against* — and is
that text the thing that EXECUTES, or merely the thing that mentions? The second
question is the one this repo keeps getting wrong, because the mentioning text
always contains the executing text, so the weaker match is green on every
correct tree and diverges only on the broken one. Mutants applied one at a time with `cp` restore are what
established that the new rule is load-bearing, and they are also what found the
block-scalar hole, the unanchored `./`, and a one-word edit widening the
exemption from `packages/store-core/` to `packages/` that left all 21 tests
green — the blanket exclusion this very entry argues is a hole, reachable as a
surviving mutant. Thirteen mutants; twelve killed; the thirteenth was **proved
inert** by a differential search over 168,420 inputs rather than argued away,
and that proof is recorded beside the line so the next person knows which kind
it is. The mutant that survives is either the assertion you did not write or a
claim about equivalence you have not checked, and those need telling apart.

### 28. The roster that was only half a record — `#7639`, `#7544`, `#7216`, `#7199`

`CONTRIBUTING.md` names the thirteen status checks that gate a merge, and
`contributing-required-checks.test.js` (`#7448`) holds it honest — in one
direction. It proves every name in the roster is a real `ci.yml` job, which
catches a renamed or deleted job: a required context nothing will ever produce
again, wedging every PR. Real, and worth catching.

The other direction had nothing at all. Nothing asked whether a job that EXISTS
is in the roster. So a job could be added, run on every PR, go red, and merge —
its red and its green being the same observable outcome at the only place the
outcome is used.

**The tell was in the issue tracker, not the code.** The same defect had been
filed four separate times, by four different reviews, once per job:

```
#7199  Release PR Subject      is not a required context   (2026-07)
#7216  Renovate Config         is not a required context   (2026-08-16)
#7544  Scripts Tests           is not a required context   (2026-08-30)
#7639  Scripts Tests           is not a required context   (2026-09-05)
```

Four issues describing one defect is the signature of a missing invariant, not
of four mistakes — and the fourth was filed 46 minutes after a `ci.yml` change,
by a review that had just walked past the same gap. Each was written as "add
this one job", which is the fix that guarantees a fifth.

**What was actually missing is a partition.** Every job in a workflow triggered
by `pull_request` produces a check-run context on every PR, so each one is
either a merge gate or deliberately not one. Measured rather than assumed: on
PR `#7638`'s head GitHub reported 23 distinct check-run contexts on
2026-09-05, and the roster described 13 of them. A count is a reading, not an
invariant — re-runs add check runs, and the number moved within the day — so what
the guard pins is the DERIVATION against the workflow files, not this figure. The remaining ten — including `Scripts Tests`, which
carries the `bash -n` parse-check over every tracked shell script and the
`merge-updater-feeds.test.sh` suite whose subject breaks the desktop
auto-updater — were in no list at all, described only by a parenthetical reading
"Other CI jobs run too — e.g. scripts/hooks jobs". A sentence is not a record.

`ci-required-check-partition.test.js` now requires the two lists to cover that
set exactly and not overlap, so a job cannot be added without someone writing a
row for it. The subject is derived from `readWorkflows()` and filtered by the
workflow's own `on:` block, not scoped to `ci.yml` — `repo-relay.yml`
contributes the `notify` context, and a one-file subject is the mistake entry 27
had just finished making one directory wide.

**A skipped required check is accepted, and that turns a dependency into a
hole.** Twelve of the thirteen required checks declare `needs: runner-target`, a
one-minute hosted gate job that is not itself required. A `needs` failure skips
the dependent rather than failing it, so the one job that can stand down twelve
required suites is the one job whose failure nothing consumes.

The chain has four links and they were not equally established — which matters,
because the lesson from `#7637` was asserting an unverified causal story inside
this very document. Three are verified:

- a `needs`-failed dependent emits a **completed check run with conclusion
  `skipped`** — measured directly, see below
- a skipped job's check run is what protection reads (observed organically on
  `Renovate Config`, at three API layers)
- this repo's own `/batch-merge` gate hardcodes `SUCCESS` and `SKIPPED` as the
  only accepted states for a required context, so on the autonomous merge path
  the hole is in our own code and needs no inference about GitHub at all

One is not: that GitHub's merge button treats a skipped *required* check as
satisfied. No required context has ever reported skipped here, and the fork-PR
precedent `CONTRIBUTING.md` cites for it never actually ran — one fork PR in
~3,500, reporting no checks, predating the `if:` gate it supposedly
demonstrates. It cannot be measured without merging a PR whose required check is
skipped, or temporarily requiring a job that skips, and neither is worth doing.

**The measurement, because the answer could have gone the other way.** The first
link was the one worth testing, because the two answers point opposite ways. Had
a `needs`-failed dependent produced *no check run*, the outcome would have been
the safe one and this entry would have been wrong: an absent required context
renders as *pending*, and a pending required check blocks the merge rather than
satisfying it. Entry 22 carries this repo's own instance,
on PR `#7023`: a run that never existed was rendered "pending" by every tool
that looked, and `/batch-merge`'s gate classifies an absent required context
`MISSING` and blocks on it. Neither of those is a reading of GitHub's merge
button — they are how absence *renders* and how our own gate treats it. So
"skipped" and "absent" had to be told apart rather than assumed: one of the two
answers would have made this entry wrong.

A throwaway branch settles it in one run, and the technique is worth keeping: a
workflow whose `on: push` is scoped to that branch alone cannot touch `main` or
any PR, so a deliberately-failing job is safe to publish. Three jobs — a gate
that runs `exit 1`, a dependent declaring `needs: gate`, and a control with no
`needs` proving the workflow ran:

```
$ gh api repos/blamechris/chroxy/commits/2f60bcb.../check-runs
  total_count=3
  status=completed  conclusion=skipped   EXP Dependent (needs the failing gate)
  status=completed  conclusion=failure   EXP Gate (fails on purpose)
  status=completed  conclusion=success   EXP Control (no needs)
```

`skipped`, not absent. The hole was real, and requiring `Resolve Runner Target`
closes it. The branch is deleted; the run and its check-runs remain queryable by
SHA, and the reading is pasted into `#7641` because a filesystem path or a branch
name in an issue is a pointer to something already scheduled for deletion.

`runner-target` has never fired: 0 failures in every run sampled — 39/39 in a
41-run job-level sample, and none in ~205 runs scanned for this job specifically
(a full 11,047-run scan was abandoned rather than exhaust the API rate limit, so
"never" is bounded by that). That is why this was never noticed, and why it was a
latent hole rather than a past incident.

**Closed in the same change.** `Resolve Runner Target` is now a required context,
so its failure blocks directly instead of being inferred from twelve dependents
going quiet — which is the point: a gate whose failure mode is *silence* needs to
be able to fail loudly itself. `Scripts Tests` and `Release PR Subject` were
promoted with it, the three that are deterministic and have no external-network
surface. The remaining seven rows stay in the not-required table with the reason
each is still waiting. #7641 is closed: its measurement is above, and the one
link still unverified — that GitHub's merge button accepts a skipped *required*
check — is recorded here rather than left open as a task nobody can action.

**Guard against it:** when a roster names members of a set, ask what enumerates
the SET. If the answer is "a person, when they remember", the roster is a
hand-maintained list beside a growing set — the first cause in this catalogue —
and the guard you need is the reverse containment, not another entry. The
direction that gets written is always roster→reality, because that is the one a
stale name makes noisy; the direction that matters is reality→roster, because
that is the one silence hides. And when the same issue is filed a third time,
stop fixing the instance.

### 29. The controls that fired only as somebody else's side effect — `#7640`

Entry 27's guard ends with thirteen mutants applied one at a time, twelve killed
and the thirteenth proved inert. That run establishes the **rule**. It says
nothing about the **controls** — the assertions that stop the rule reporting
green over a tree it never examined — and the difference is easy to miss,
because the controls did go red during it.

They went red as a *side effect*. Truncating `git ls-files` trips
`MIN_TRACKED_FILES`, so the mutation table shows the floor VALUE is reachable.
It does not show the floor is PRESENT: delete the assertion and truncate the
listing and the run is red either way, because five other things notice a tree
with no suites in it. **"A floor fired" and "this floor is guarded" are
different claims, and only the second is a guard.** Against the real tree git
never fails to spawn, never exits non-zero and never returns a short listing —
so for every one of these, absence and success were the same observable outcome.

Six controls, and measuring them one at a time was worth more than the fix:

**One was pointed the wrong way.** The `git`-versus-`readdir` cross-check said it
existed because "`git ls-files` going stale or **returning a subset** is
otherwise indistinguishable from a tree with fewer suites in it". It computed
`git \ disk`. A shrunk enumeration removes the very rows it would have compared,
so the result is `[]` *by construction* — the empty set is a subset of
everything. Measured: it passed green under six separate collapses, including
one that dropped a third of the subjects. Not unproven — **inert, with a
rationale naming the direction it did not assert.** Entry 13's shape, in the
guard written for entry 13, for the third time.

**One floor could not see the failure it was for.** `runs.length >= 50` counts
both YAML spellings together. `stepRun()` reads plain and block scalars by
different branches, and the live split is 93 plain to 42 block — so removing the
block branch leaves 93, clears the floor, and drops a third of every workflow's
shell out of the search with every rule still green. A floor calibrated so far
below the realistic degradation is a floor in name only. It now has a companion
that counts multi-line bodies, which is the only spelling that can produce one
and so needs no second copy of the parser.

**One control's real defence was an environment variable nobody had considered.**
`trackedFiles()`'s docblock argues at length that `GIT_LITERAL_PATHSPECS` could
silently shrink the subject set, and drops the pathspec for that reason. The
argument is right and it is aimed at the one variable the fix had already
neutralised — with no pathspec there is nothing to reinterpret.

```
git ls-files -z                                   -> 2496 files, exit 0
GIT_LITERAL_PATHSPECS=1 git ls-files -z           -> 2496 files, exit 0    (no effect)
GIT_INDEX_FILE=<nonexistent path> git ls-files -z ->    0 files, EXIT 0
GIT_INDEX_FILE=<empty file> git ls-files -z       ->    0 files, exit 128
GIT_WORK_TREE=/tmp git ls-files -z                -> 2496 files, exit 0    (no effect)
GIT_DIR=<not a repo> git ls-files -z              ->    0 files, exit 128
```

A `GIT_INDEX_FILE` pointing at a path that does not exist is the dangerous one:
git reads a missing index as an empty one, so zero files at exit 0 — "found
nothing to check" wearing "nothing wrong", reachable from the environment with
no edit to the repo. `spawnSync` passes the whole inherited environment unless
told otherwise. The family is scrubbed now, following `#7281`'s precedent, and
`MIN_TRACKED_FILES` stays as the second strap rather than the only one.

**Two rows of that table were wrong when this entry was first written, and the
correction is the more useful half.** It recorded `GIT_INDEX_FILE=<empty file>`
as `0 files, EXIT 0` and `GIT_WORK_TREE=/tmp` as a 22-file shrink. Neither is
true: an empty file is a malformed index and git exits **128**, and
`GIT_WORK_TREE` has no effect on `ls-files` at all, which reads the **index**.
The first came from `cmd | wc -c; echo $?` — the pipe reports `wc`'s status, not
git's, a trap already written down in this repo's own notes. The second came
from a reading taken in a different checkout, so the 22-file delta was two trees
differing, not a variable doing anything.

Both survived into the code comments, into four separate places in the guard,
and into this entry, and were caught only by a review pass that re-ran the
commands. **A measurement pasted into doctrine is load-bearing for every later
reader, and a wrong one is worse than none** — the conclusion happened to
survive (the scrub is still right, for the nonexistent-path reason), which is
exactly how a bad measurement persists. `GIT_WORK_TREE` stays in the list on
CATEGORY now, and says so, rather than pretending to a measurement it does not
have.

**And an exemption pinned the runner's name, never its glob.** `GLOB_COVERED`
asserts `packages/store-core`'s `test` script is still `vitest run`. Its stated
basis is about *discovery* — that `vitest.config.ts` "sets only timeouts and
workers and says so" — and nothing read that file. Adding
`include: ['src/**/*.test.ts']` to it, a routine "stop vitest wandering outside
src" edit, leaves all four exemption checks green while making the exemption
false; `packages/store-core/scripts/__tests__/export-targets.test.mjs` is named
by **no workflow step** (verified), so it would then be discovered by nothing and
enumerated by nothing. `#7504` reproduced through the block written to prevent
it.

The exemption now checks native `vitest list --filesOnly` output, with positive
and negative controls for coverage settings and discovery narrowing. In `#9979`,
only the seven subtests that spawn Vitest skip on Windows: those probes exceeded
even a raised 90s timeout under concurrent CI load (PRs `#10022`, `#10024` and
`#10026`). They check shared repo config, not Windows path semantics. Linux's
Server Tests still runs every discovery check and its fail-closed controls;
Windows still runs every other subtest, including the empty-exemption refusal
before spawning. The file stays outside `WINDOWS_EXEMPT`. The skip is not a
reason to accept a vacuous exemption: narrowing discovery must still make the
non-Windows check go red.

**The half a synthetic case cannot reach, and the claim that was wrong about
it.** Extracting each control into a pure function proves the *assertion* fires.
It does not prove the assertion is still *called*. The fix threaded each control
so it returns the value it validates, and this entry's first draft said that made
the call load-bearing — delete it and you get an `undefined` deref. The mutation
run said otherwise: **a control that returns its argument is a no-op to remove**,
the same array stays in the same variable, and all four call-site mutants
survived. The call sites are pinned at the source text instead, with the roster
of controls *derived* from the source rather than typed, and the claim reduced to
what it can carry: the call is written. Recorded rather than quietly corrected,
because "I threaded the value so the call is covered" is exactly the plausible
sentence that becomes entry 13's shape.

**Three of the six controls' own fixes were themselves unproven, and a review
pass found it.** Extracting `enumerationDisagreements` proves the COMPUTATION;
the two `assert.deepEqual` refusals in `checkedAgainstDisk` that turn it into a
control had no case at all, because the real tree never disagrees. `assertReaderSane`
— named in the issue — was only RELOCATED into a wrapper, which is not a proof of
anything; its five sub-assertions still had none. And the source-level call-site
guard, the fix for the surviving call-site mutants, **stripped `//` comments
only**: block-commenting the `checkedAgainstDisk` call, the ordinary editor
gesture, left the roster rule green, and combined with a shrunk enumeration the
whole file reported 69/69 with a tracked suite silently outside the subject set.
That stripper was transcribed from `invokes()`, which is *correct* — because
shell has one comment form and JavaScript has two. **The copy was of a working
function and was still wrong**, which is a sharper version of the
copy-always-drifts rule: a transcription can fail on the first day, in a
language the original never had to consider.

**And the scrub itself was broken on one of the two platforms it runs on.**
`{ ...process.env }` copies out whatever casing the OS holds — Windows spells it
`Path`, not `PATH` — while Windows resolves a variable lookup without regard to
case. So `delete env['GIT_DIR']` leaves an inherited `Git_Dir` in the copy for
the git subprocess to read: a scrub that silently does nothing on Windows. The
required `Server Windows Tests` leg found it on this change's first CI run, in
the *assertion* (`assert.ok('PATH' in env)`) before the *scrub*, which is the
same mistake twice — a check written on a POSIX developer's machine, naming a
member of a set instead of quantifying over it. Both are folded now, and the
"nothing else was dropped" case quantifies over the environment rather than
naming `PATH`. **A guard's own cross-platform leg is a reviewer no panel
replaces**, and the argument for keeping the Windows suite required is that it
caught a defect in the fix for a false-safety bug, in the one place a false
positive costs nothing.

Thirty-nine mutants, thirty-nine killed, each red in 0.2s naming its own case.
Three survived a first pass and none was argued away: a floor whose own
derivation had no synthetic proof, a comment-stripper the real body could not
exercise, and a slice ceiling inert against a healthy file. Each got the
treatment the rest had. That is the pattern to copy — **the survivor is the
finding**, and the temptation is always to write the paragraph explaining why it
is fine.

**Guard against it:** a mutation table proves the mutants it contains. When the
subject is a guard, the controls are a second subject with a second table, and
the tell that you have only written the first is that every control's red is
*also* somebody else's red. Mutate each control **alone**, against a subject that
is otherwise healthy — and if you cannot construct that subject from the real
tree, that is the finding, not an obstacle: it means the control and its absence
are indistinguishable, which is the whole of this catalogue in one sentence.

Three corollaries this entry paid for. **Relocating a control is not proving
it** — moving `assertReaderSane` into a wrapper changed where it is called and
nothing else. **Extracting the computation is not proving the assertion** — the
pure function and the `assert.deepEqual` that consumes it are two subjects.
And **re-run every measurement you are about to write down**, especially the
ones that support a conclusion you already believe: two of the four readings
pasted into this entry were wrong, the conclusion survived them anyway, and that
is precisely why nobody looked again for a day.

**The same shape, one layer up, closed later in `#7647` / `#7658`.** This entry
fixed the run-body floor inside `ci-scripts-tests-registration.test.js`. The
SHARED control it threads, `assertReaderSane`, still read only raw step lines and
never called `stepRun()` at all — so deleting `stepRun()`'s block-scalar branch
dropped 42 of 135 run bodies while the one function whose job is to say "the
reader is still working" reported it healthy, for all of its consumers at once.
It now floors each YAML spelling separately.

Writing that fix reproduced this entry's own lesson immediately. The first
version counted a step as plain when its head was merely **not** a block head,
which quietly swept the third spelling — a QUOTED scalar — into the plain bucket:
with `stepRun()`'s plain branch deleted, a corpus of 45 quoted heads and 25 block
ones kept the floor green. A floor whose stated subject is one branch, cleared by
a sibling branch — and the comment beside it claimed the quoted spelling was
excluded, so the prose described a check the code did not perform (`#7290` /
`#7291`) in the very patch written to close that class. Review caught it; the
counterexample is kept as a test. **The floors count bodies of the right SHAPE
and cannot inspect content** — a dedent that corrupts every line still passes —
which is now written beside them rather than left to be assumed.

### 30. The flag that stopped the interpreter — `#7645`

Entry 27 records three fail-opens fixed in the anti-orphan guard's
`isCommandPosition`, and every one of them was about the **command word**:
`chmod +x ./x`, `cp ./x /tmp/`, `node --version && echo "see x"`. The tail of
the rule was

```js
words.slice(1).every((w, i, rest) => w.startsWith('-') || (i === rest.length - 1 && w.endsWith('/')))
```

— any `-`-prefixed word, unconditionally. **The flags were never looked at**,
and a flag is exactly how you tell an interpreter not to interpret. Measured
against the shipped predicate:

```
WIRED  | bash -n <suite>            | parses, executes NOTHING
WIRED  | sh -n <suite>              | parses, executes NOTHING
WIRED  | bash --norc -n <suite>     | the same, behind a harmless flag
WIRED  | node --check <suite>       | compiles, executes NOTHING
WIRED  | node --help <suite>        | the argument is ignored entirely
```

This is entry 12's shape — a value validated under one grammar and re-parsed
under another. `bash <path>` is checked as a *shell command word*; bash then
reads `-n` under its own option grammar as *do not execute*. The guard and the
shell agree on every character and disagree on what happens.

**And `bash -n` is the idiom one step up.** The `scripts-tests` job
parse-checks every tracked shell script with a `bash -n "$f"` loop — inline in
the step when this was written, and in `scripts/parse-check-shell.sh` since
entry 31 (`#7646`) — from the step immediately before the suite invocations.
"The suite is flaky, let us just syntax-check it for now" is a copy of the
idiom one step above, the step exits 0 having executed zero assertions, and
this guard — the one written because `merge-updater-feeds.test.sh` ran in no
step for its whole life — calls it wired.

**The fix is an allowlist, and an empty one.** A denylist of no-exec flags is
entry 15 again: `-n`, `--check`, `-e`, `-p`, `-c`, `--help` are the ones
somebody thought of, and predicting a shell is unwinnable. All fifteen wired
invocations in this repo spell **zero** flags — measured, `bash <path>` or
`node <path>`, one line each — so refusing every flag costs nothing today, and a
future `node --test <path>` is reported as an ORPHAN: a false positive, loud,
and answered by adding the flag with the reason it preserves execution.

**A second claim in the same function was false.** Its header credited the
bare-name rejection with covering heredocs — "a heredoc body line naming a suite
would otherwise read as running it". It covers the *bare-name* spelling only;
`cat <<EOF` / `bash <suite>` / `EOF` documents an invocation and read as
performing one. Heredoc bodies are data, not commands, and are blanked now.

**And the fix for that grew the same defect three times over while being
written.** All three were found after the first version was pushed, two of them
by an adversarial review pass and one by its own new test on the first run:

1. `HEREDOC_START` carried a comment saying a negative lookahead kept `<<<`
   here-strings from opening a body — **describing a lookahead the regex did not
   contain**. Its own case caught that immediately.
2. The lookahead was then added, and the comment upgraded to "both lookarounds
   are load-bearing". Also false: a differential search over 204,204 strings
   found **zero** inputs where dropping `(?!<)` changed the result, and six where
   dropping `(?<!<)` did. An inert guard with a comment claiming otherwise, which
   is the same shape one layer along.
3. The delimiter grammar was narrower than the shell's — `'...'`, `"..."` or
   `[A-Za-z_][A-Za-z0-9_]*`, where the shell takes any word. `cat <<\EOF`, the
   standard backslash-quoted literal heredoc and exactly equivalent to
   `<<'EOF'`, matched nothing, so no body was opened and every line in it was
   handed back as a live command. A **total fail-open of the protection the
   function was added to provide**, verified against real bash.

Item 3 carries the generalisable lesson, and it is about POLARITY. The function's
docblock defended strictness — "a lenient match ends the body EARLY and hands the
remaining data lines back as commands, which is the dangerous direction" — and
that argument is sound *for the terminator*. At the START the polarity inverts: a
missed start fails to blank the body at all, which is the same danger by the
opposite route. **Strictness is not a direction; it is a direction per end**, and
the first version applied the terminator's argument to the start.

A fourth, from the same review: `invokes` composed the passes in the wrong ORDER.
It stripped comments and *then* tracked heredocs, so the stripper manufactured a
terminator the shell never sees — `EOF # not the terminator` strips to `EOF`,
closes the body early, and hands the following `bash <suite>` back as a live
command. Blanking bodies first means the stripper only ever sees lines the shell
would have executed. **A stateful, line-ordered pass must not be fed text a
line-local rewrite has already changed**, and the rewrite's own comment said its
"only effect is to report a wired suite as an orphan" — true when it was consumed
line by line, false the moment something downstream tracked state across lines.

**No count is given for how many times entry 13's shape has now appeared in this
one file, and the first version of this entry gave one — "the fourth time" —
which was wrong.** The file labels more than twice that many. A tally beside a
growing set is the first cause in this catalogue, and putting one in the entry
about not doing that is its own small demonstration.

**The same sentence went stale a second time, on hoist — `#7661`.** That
comment's claim is not a property of the stripper; it is a property of the
CONSUMER. Discarding text can only report an orphan while the caller asks *does
anything invoke this*, and the moment a caller asks *how many times*, the same
discarding is an undercount — silent, and exactly the misconfiguration that
caller exists to catch. #7661 hoisted this predicate into
`tests/helpers/workflow-reader.js` for a second consumer that counts npm
resolves per job, and the stripper had to be made quote-aware in the same change
because repo-relay.yml really does carry `echo "… — see #7632."`, which it cut
mid-string. **A "safe direction" recorded in a shared module is a claim about
every future caller, and a hoist is where it silently stops being true.** Say
which caller the direction is safe FOR, or make the function right.

**Guard against it:** when a guard decides that some text *runs* a file,
enumerate the ways the same text can be true and the file still not run. The
command word is the obvious axis and it is the one everybody checks. The others
— a flag that suppresses execution, a position that is data rather than code
(a heredoc body, a string literal, a comment) — are found by asking *what would
I write if I wanted to disable this without deleting the line?* Every answer to
that question is a test case, and `bash -n` was the first one anybody asked.


### 31. The guard that asserted the config's spelling — `#7646`

Entry 23 closed `#7504` by adding a step that parse-checks every tracked shell
script. The guard written to protect *that step* asserted three regexes over the
step's YAML **text**:

```js
assert.ok(/git ls-files -z '\*\.sh'/.test(step), ...)
assert.ok(/-lt 20/.test(step), ...)
assert.ok(/exit 2/.test(step), ...)
```

It never ran the shell and never evaluated a branch. **All six mutations `#7646`
reported do survive all three assertions** — the guard is exactly as weak as the
issue says, and every one of them was re-run to confirm it. Four of the six are
*silent*, which is the property that matters:

- the floor demoted to a `::warning`, with `exit 2` relocated into live dead code
- the floor inverted to `-gt 999999`, with `-lt 20` surviving in live dead code
- `rc=1` replaced by a `::warning`
- `exit "$rc"` replaced by `exit 0`

The last two turn the entire sweep into a no-op that reports success — the exact
class the step exists to prevent — with every assertion green.

**Each regex was also weaker than it read.** `/exit 2/` is a *substring* match,
satisfied by `exit 20`, `exit 255`, or `echo "would exit 2"`; `/-lt 20/` by
`-lt 200`. That is entry 13's shape — a guard whose comment describes a stronger
check than its code performs — sitting inside the guard for entry 23.

**The other two survive the guard without being silent, and the difference is
worth the paragraph.** Neither is a counter-example to `#7646`; both are cases
where the consequence attached to the mutant does not follow from the command
written beside it.

`#7646` gave the narrowing as an APPENDED pathspec — `git ls-files -z '*.sh' --
scripts packages/server`, "13" and "23" files. Git **unions** pathspecs; it does
not intersect them. Re-measured:

```
git ls-files -z '*.sh'                                            ->   32
git ls-files -z '*.sh' -- scripts                                 ->   61
git ls-files -z '*.sh' -- scripts packages/server                 -> 1048
git ls-files -z '*.sh' ':!packages/app/*' ':!packages/desktop/*'  ->   25
```

The appended form *widens*. All 32 scripts stay in the set, ~1016 non-shell files
join them, `bash -n` chokes on the `.mjs` among them and the step exits 1 with
around a thousand annotations. It survives the three regexes and still fails the
job — a regex survivor and a runtime screamer, the opposite of silent. The
issue's numbers describe an intersection git never performs.

And `| head -c 100000` is an **equivalent mutant**: the whole NUL listing is 1397
bytes, so it truncates nothing — `cmp` reports the two outputs byte-identical. It
survives a perfect test suite because it changes no behaviour on any input.

**The class both named is real; only the spellings were wrong.** The narrowing
that works is an EXCLUDE, the one pathspec form that does intersect: the fourth
line above keeps the asserted literal byte-for-byte intact, drops exactly the
seven files `#7646` listed, and lands at 25 — above the runtime floor, so the job
stays green too. The truncation that works is `head -c 60`. Both are in the
mutation record now, and both go red. **A measurement inside an issue is a lead,
not a reading**: the consequence was right, the command was not, and the only
thing that told them apart was re-running it.

**The cause is structural, not a weak regex.** The loop lived in `ci.yml`, where
no lint and no test in this repo could execute it — entry 11's shape, a check in
CI config that nothing in the repo can reach. Matching its spelling was not a
lazy choice; it was the only thing available. So the fix is not a better regex.
The loop moved into `scripts/parse-check-shell.sh`, the step became one
invocation of it, and `scripts/__tests__/parse-check-shell.test.sh` now RUNS it
against synthetic git repos and asserts on exit codes: a nested subject parsed
(a narrowed pathspec goes red), the alphabetically last file parsed (a truncated
enumeration goes red), a tree outside git exiting 2 rather than 0. Seventeen of
nineteen mutants are killed, including every one above.

**Two of those nineteen are the real lesson, because the first version of this
fix did not kill either.** Both were found by review, after the suite was written
and green.

The first: `case "$f" in packages/*) continue ;; esac`, inserted between the
enumeration and the parse. The listing is untouched, so the count is untouched;
the sweep printed `parsed 32`, exited 0, and parsed 15. It survived all 23 cases.
Two things were wrong, and both had to be fixed:

- **`count` meant *enumerated*, not *parsed*.** It is incremented AFTER `bash -n`
  now, so the number and the word "parsed" mean the same thing, and any `continue`
  above it shows up in the count. That alone kills a skip keyed to a FILENAME,
  which no fixture shape can see.
- **The fixtures were the wrong SHAPE.** They were built under `mktemp` with
  directories named `pkg/a/scripts/` and `pkg/b/deep/nested/` — nothing named
  `packages/`. A mutation keyed to a real path is only observable in a fixture
  that has that path, so `':!packages/server'` dropped ten real files, cleared
  the floor, exited 0, and no fixture could see it either. The fixture's
  directory set is now DERIVED from `git ls-files -z '*.sh'` in the real repo,
  so a new script directory is covered for free and a typed list never drifts
  from the tree it is meant to mirror.

Neither fix subsumes the other: the counter catches what the shape cannot
(filename-keyed skips), and the shape catches what the counter cannot (a skip
that also bumps the counter — a two-site mutation, measured surviving until the
fixtures were reshaped).

Above them both sits a case that derives the count a SECOND time straight from
`git ls-files` and compares it with what the script prints: nothing hardcoded, so
it is not a number beside a growing set, and it kills every narrowing, truncation
and early `break` against the real tree at once. Its blind spot — a mutation
applied identically to both derivations — is written in its comment rather than
left implied.

**A third defect came from the environment rather than the logic, and its first
fix was itself vacuous — twice.** An exported `CDPATH` makes `cd` ECHO the
directory it resolved to, so `ROOT="$(cd "$(dirname "$0")/.." && pwd)"` captures
TWO lines and every use of it afterwards is a two-line string. Measured
identically on macOS bash 3.2.57 and Linux bash 5.2: `CDPATH=. bash
scripts/parse-check-shell.sh` exited 3 with a garbled path that never named
`CDPATH`, and the test harness — which has the same construct — died with
"HARNESS BROKEN". It fails closed, so it is diagnosability rather than a false
green, but `CDPATH=.` is an ordinary line in a shell profile and the script's
header invites hand invocation.

Both fixes for it were wrong before they were right, in the two ways this
catalogue keeps recording:

- the harness's scrub was placed with the existing `GIT_*` scrub, which sits
  BELOW `REPO_ROOT` — after the `cd` it was meant to protect. It fixed nothing,
  and the suite still died under `CDPATH=.`.
- the new case invoked the script by an ABSOLUTE path, and `cd` consults
  `CDPATH` only for a RELATIVE operand. The case passed with the scrub deleted
  outright — a case that tests nothing, caught only because the scrub was
  removed to see whether it went red.

The second is the more instructive: it is entry 21's shape reached from the
other side. The case did not derive its expectation from its subject; it failed
to construct the CONDITION the subject is guarded against, so the subject was
never exercised. **Adding a guard and adding a case that reaches it are two
different pieces of work**, and only removing the guard tells them apart.

**The two survivors are disclosed rather than argued away.** Removing `set -euo
pipefail` survives the whole suite: every failure the script cares about is
checked explicitly, so the line is a floor against future edits and no test can
make it observable today. It is recorded as inert in the script's own header.
The other is `head -c 100000`, which is **equivalent** rather than uncaught — it
truncates nothing, so no test can kill it. A survivor described as covered is how
a catalogue entry becomes a catalogue entry; so is an equivalent mutant counted
as a kill.

**Moving the subject created a new hole, and closing it is the other half of the
fix.** The registration rule quantifies over `scripts/__tests__/` — test suites —
not over the subjects they test. Deleting the `run: bash
scripts/parse-check-shell.sh` step would leave the new suite passing and nothing
parse-checking the tree: entry 23's own shape, one level up. A wiring assertion
now stands in the describe the three regexes vacated, and it reuses the shared
`invokes()` predicate rather than a fresh `.includes()`, so it inherits that
function's heredoc blanking, comment stripping and no-exec-flag rejection
instead of re-deriving them wrong.

**Guard against it:** a guard that reads its subject as *text* can only ever
assert spelling, and spelling is preserved by every mutation worth worrying
about — appending, inverting, relocating a literal into dead code. When you find
yourself matching a regex against a config file, the finding is not the regex.
It is that the behaviour lives somewhere nothing can execute it. Move the
behaviour to where a test can run it, and leave behind only the one claim config
can actually carry: that it is still wired.

### 32. The harnesses that reported success over zero cases — `#7653`

Eleven of this repo's sixteen hand-rolled test harnesses printed their normal
summary with every counter at zero and exited 0. "All cases passed" and "no case
executed" were the same observable outcome — cause 2, in the files whose whole
job is to notice cause 2.

Measured by silencing every counter increment in a copy and running it:

```
scripts/__tests__/lint-no-nul-bytes.test.sh          PASS — all 0 cases         rc=0
scripts/__tests__/docker-entrypoint.test.sh          passed: 0  failed: 0       rc=0
scripts/__tests__/merge-updater-feeds.test.sh        Results: 0 passed, 0 failed rc=0
packages/desktop/scripts/verify-entitlements.test.sh 0 passed, 0 failed          rc=0
```

Fifteen of the sixteen are `set -uo pipefail`, not `set -e`: a case can stop
executing without stopping the run — a failed `mktemp`, a fixture directory
never created, a renamed helper, an early `return`, a moved subject. The run
keeps going and the summary reports success over whatever is left, or over
nothing. `verify-entitlements.test.sh` is the exception and reaches the same
zero-case green by another route: it is `set -euo pipefail`, but its cases sit
in `if`/`else` blocks, where a nonzero status is a branch rather than an abort.


`merge-updater-feeds.test.sh` is the sharpest: its subject is the release
updater-feed merge that entry 23 (`#7504`) was filed about, so a silently-empty
run there restores exactly the blind spot `#7504` closed.

**The issue's own table listed five, and the tree held eleven.** It enumerated
`scripts/__tests__/*.test.sh` and so missed `packages/desktop/scripts/
verify-entitlements.test.sh` — outside that directory, same defect — and every
hand-rolled `*.test.mjs` beside it. Cause 1, in the bug report for cause 2. The
fix therefore enumerates from `git ls-files` rather than from a list, and the
first run of that enumeration found a seventeenth file the *author's* hand-scoped
roster had missed.

**Adding a floor and proving it fires are two different pieces of work.** Five
harnesses already carried a floor and were fine — four a lower-bound
`MIN_CASES`, one (`parse-check-shell.test.sh`, entry 31) the EQUAL
`EXPECTED_CASES` the eleven copy. Eleven now carry one too.
 What makes them stay true is `scripts/__tests__/harness-case-floor.test.mjs`,
which neuters each harness's counters in a sibling copy and requires the copy to
go red — behaviour, not a grep for the floor's spelling, so it accepts both floor
idioms in the tree (an EQUAL `EXPECTED_CASES` where a harness enumerates its
cases literally, a lower-bound `MIN_CASES` where the count derives from the tree)
without a roster of accepted spellings.

**Three things it got wrong first, each caught by a mutation and not by a test:**

- The neuter regex was line-anchored, so it missed every increment written inside
  a one-line function body — `docker-entrypoint` reported all 5 of its cases and
  `parse-check-shell` 11 of 25, and the floors still fired because a *partial*
  neuter is still below the floor. Asserting "reported **zero**" rather than
  "reported fewer" is the only reason that was visible.
- The exit-code assertion was inert. Deleting `assert(code !== 0)` left the guard
  green, because the negative control was a harness with *no floor at all*, which
  is rejected for printing no floor line. A floor that prints and then exits 0
  anyway — `#7646`'s "demoted to a warning" — needed its own control.
- Failing to self-identify was recorded as a failure and execution continued, so
  the guard became a subject of its own behavioural pass: it neutered a copy of
  itself, the copy re-enumerated and neutered the original, and the run had to be
  killed. A SIGKILLed process runs no `finally`, so it left 48 probe copies in the
  tree. A false precondition must **stop** the run, not be noted while the body
  proceeds.

**And two more that only the review found, both of them this same class one turn
deeper.** The roster admitted `#!/usr/bin/env bash` and nothing else, so a
harness written `#!/bin/bash` — five tracked scripts here already are — left the
roster silently. Nothing noticed, because the summary floor's expectation is
`FIXED_CASES + subjects.length`: it SELF-ADJUSTED from 22 to 20 when two
harnesses were dropped, and printed `20 passed, 0 failed`. A coverage check whose
expectation comes from its own subject is entry 21's `#7424` — reproduced inside
the guard whose PR adds that very cause to `CLAUDE.md`. Widening the regex fixes
today's instance; what fixes the class is asserting the roster's COMPLEMENT
against a written list, so a file leaving has to be justified in a diff. An
exclusion set is the one place a hardcoded list is the right shape: the danger
with a list beside a growing set is that it fails to grow, and here failing to
grow is precisely what must go red.

Separately, **five of the six assertions in the checker could be deleted with the
whole guard still green** — the same survivor that had already been found and
fixed for the sixth, left standing for the rest. Two synthetic controls cannot
exercise six assertions: an unfloored harness is rejected by the first thing that
reads its output, so everything behind that is unreachable. There is one control
per assertion now, each shaped so that its assertion is the only thing that can
reject it, and the deletion sweep runs 6/6.


**Guard against it:** any component that counts its own cases and exits on
`failures > 0` reports success when the count is zero. The floor is five lines;
the part that decays is whether it is still reached, so prove it by removing the
cases, not by reading the code. And when a bug report hands you a list of
affected files, the list is a lead — enumerate the class yourself.

### 33. The roster guard whose "catalog" was the seed it was checking — `#7731`

Epic `#7721` replaces hand-maintained model rosters with what each provider's
own producer reports. `#7731` is the guard that keeps them replaced: for every
selectable provider registry, FORWARD (every id the registry can emit resolves
to metadata, to a pricing outcome that is a number or an explicit UNKNOWN, to an
id `set_model` accepts, and to reasoning levels `set_thinking_level` accepts) and
REVERSE (every id in the static seed is in the producer's catalog or is declared
retired). The reverse half is the direction the same gap was filed four times
for — `#7199`, `#7216`, `#7544`, `#7639`, entry 28.

**The first draft was cause 1 with two extra steps, and only a mutation found
it.** It read the producer's roster from `registry.getModels()`, which looks like
the obvious source and is not: `createModelsRegistry` falls back to the STATIC
SEED whenever a probe answers with nothing. So on the exact input the guard
exists for — a fetch that failed, a binary that answered zero rows — the "producer
catalog" it compared the seed against WAS the seed, every id matched, and the
reverse direction passed. Cause 2 and the `#7503` empty-filter shape at once:
could-not-fetch was not distinguishable from everything-is-fine, and the
comparison it reported as clean was `seed ⊆ seed`.

The mutation that exposed it is the one the issue mandated for a different
reason — make the stubbed producer return zero rows — and it went red on three
OTHER assertions while the two it was aimed at stayed green. **A mutation that
reds the wrong tests is a finding, not a pass.** The producer roster is now what
the stub PUBLISHED, recorded as it is sent, and it must additionally be shown to
have been INGESTED (every published id is served by the registry), so a stub that
published into the void cannot stand in for a producer that answered.

**A second defect in the same draft, same class.** One seed was captured after
the first publish. A config-driven endpoint's `getFallbackModels()` switches to
the discovered catalog the moment discovery lands and never reports the
operator's seed again, so that "seed" was the catalog wearing the seed's name —
entry 21's `#7424` reached by accident rather than by design. Static seeds are
now captured once at module load, before any producer answers.

**The `#7424` shape was then pinned deliberately.** Rewriting the producer
roster to `STATIC_SEEDS.get(name)` — the expectation taken from the subject —
makes the reverse assertion unfalsifiable: a fake id added to the seed stops
going red. It does not make the FILE green, because three controls fire on it
(the unset-catalog probe, the zero-row probe, and the REPLACE check). That is the
point of writing controls for the guard's own failure modes rather than only for
its subject's: the bad shape is not merely discouraged, it cannot be adopted
without a red.

**What the two-direction rule bought elsewhere.** Every roster the guard holds
by hand is checked against its derived counterpart in both directions: the
stubbed-producer map against the derived eligible set, and the not-selectable
exclusions against `listProviders()`. An exclusion set is the one place a
hardcoded list is the right shape — failing to grow is exactly what must go red —
and the reverse-direction skip list is not one: it is derived from
`refreshModels` / `staticModelsAreRecommendations` / `compatEntry`, and a test
flips those seams at runtime (grant `gemini` a `refreshModels` and it must LEAVE
the skip list) rather than reading the list back.

**Three more of the same class, all found by REVIEW rather than by a mutation.**
(a) The `pricingSource === 'none'` branch opened with
`assert.equal(rates, null, '…provider declares no pricing seam yet resolved
rates…')` — and the helper it read returns the literal `null` by construction for
that branch. It asserted a constant the test had just produced while its message
described a check the code did not perform: entry 13's shape (`#7290`/`#7291`)
inside the file documenting it. Under a one-line mutation making the production
pricing path fabricate an all-zero rate — the exact silent zero the headline
claim is about — the old assertion stayed GREEN and the replacement
(`getModelPricing(id) ?? null`, the production module-level seam) went red.
(b) "Does this pricing seam ignore the model id?" was answered with
`_getPricing.length === 0`, which answers a different question: a per-model seam
written `(model = null)` or `(...args)` has length 0 and would have been admitted
as a declared flat rate. The rule is now three behavioural clauses — the seam must
answer something for an id it cannot know, its answer must not move with the id,
and the rate THIS id resolved to must be that same declared rate.
(c) The deprecation roster the PR introduces was checked against the seed in both
directions and against the catalog in only ONE: an id declared retired that the
producer still offers hit `if (catalogIds.has(id)) continue` in the first loop and
was never examined again. That is entry 28's shape, committed in the PR whose
argument is entry 28. The guard's thesis has to apply to the rosters the guard
itself introduces.

**The three FORWARD skips got what the reverse skip already had.** Each
`continue` for an absent seam — no `getModelMetadata`, `modelSwitch: false`, no
row carrying `reasoningLevels` — is a place a provider can leave a check with
nothing going red, so each skip set is now derived from its loop's own predicate
and pinned. Flipping `claude-channel`'s `modelSwitch` to `true` in the source
reds the pin; before, it silently moved a provider into a checked bucket nobody
counted. Two non-vacuity assertions were also inert — implied by their own loops —
and are now pinned against the stubbed producer's payload instead, which caught a
mutation dropping a reasoning level on its way to the wire.

**What the guard ACCEPTS, stated because the entry above is otherwise a list of
shapes it avoids.** `CODEX_PRODUCER_MODEL_LIST` is a frozen hand-transcription of
codex-cli 0.154.0's `model/list` and nothing can notice when it goes stale; the
re-record trigger is a codex-cli bump, written at the top of the test file. And
the reverse half is thin: the Claude-family registries declare no `refreshModels`,
so it covers exactly one real provider plus one synthetic until CAT-1. A guard
that documents only its strengths is a guard whose limits get rediscovered.

**Guard against it:** when a guard compares two rosters, ask where each one would
come from if the thing being guarded were broken. If the answer is "the same
place", the guard has no failing input. When an assertion's subject is a value
the test itself computed, ask what production seam would have to be wrong for it
to fire — if there isn't one, it is decoration. And read a mutation's output, not
just its exit code — `!= 0` hides which assertion actually fired.

### 34. The flag that does not exist on half the fleet — `#7280`

`O_NOFOLLOW` is a POSIX flag. Node exports it only under `#ifdef O_NOFOLLOW`, so
on win32 `fsConstants.O_NOFOLLOW` is `undefined` — and `undefined` in a bitwise
OR **coerces to `0`**. Measured on the chroxy-win host (Win 11, Node 22.23.1):
`O_NOFOLLOW: undefined`, `O_WRONLY | O_NOFOLLOW | O_TRUNC === 513`. The
O_NOFOLLOW term contributed nothing.

Six `open()` calls across `ws-file-ops/reader.js` and `ws-file-ops/memory.js`
relied on that flag to refuse a symlink at the final component — the
post-validation TOCTOU defence for every dashboard file read, write, append and
memory read. On Windows **four** of them — the three `O_RDONLY` reads and the
`O_APPEND | O_CREAT` append — opened the symlink's **target** instead:
silently, no error, no log line. The comments around them asserted the
protection in plain English (`memory.js`: "The final open uses O_NOFOLLOW to
refuse a symlink"), which was true on POSIX and false on win32.

The other two pass `O_WRONLY | O_TRUNC`, which Windows rejects with `EINVAL`
outright for an entirely unrelated reason (#7284, measured in
`docs/records/windows-path-containment-7273.md`). Worth stating rather than
rounding up to "all six", because the distinction is the point of this
catalogue: those two were not *defended*, they were *unreachable*, and the
accident that made them safe disappears the moment #7284 is fixed by adding a
create disposition. A guard whose current safety is supplied by a neighbouring
bug is the same false safety one layer over. (#7284 part 1 has since landed, and it
did not add a create disposition: the win32 branch of `openNoFollow` opens
without `O_TRUNC` and truncates the fd it has just identity-checked, so the two
write sites are now defended rather than unreachable, and a refused open
truncates nothing.)

**Why no test could go red.** Each site's refusal is observed through its ELOOP
branch. With the flag gone the open SUCCEEDS, so the ELOOP branch is
unreachable and every symlink-refusal test passes on Windows *by never reaching
the branch it means to test* — cause 2 in its purest form, and the reason this
is not a coverage problem: the coverage is real, it just measures a different
platform's code path. The Windows CI job runs all these files and was green
throughout.

**Two things that make this class hard to see.** The flag is a CONSTANT, so
there is no call to inspect and nothing to stub; and the degradation is a
silent numeric identity (`x | undefined === x`), not a throw. A missing FUNCTION
would have been a `TypeError` on the first Windows run. A missing constant is a
no-op that type-checks, lints, and reads correctly at the call site.

**The fix** is one helper — `ws-file-ops/open-nofollow.js` — that every site
routes through. POSIX ORs the real flag in, unchanged. win32 assembles the
refusal: `lstat` before the open (a reparse-point symlink or junction is refused
without opening it), the open, then `fstat(fd)` against a fresh `lstat(path)` on
`dev` + `ino` with `{ bigint: true }`, because a Windows file index does not fit
in a Number. A mismatch, a symlink that appeared, an lstat that failed, or an
inode of `0` (the comparison would be vacuous) all close the fd and refuse with
`code: 'ELOOP'`, so the callers' existing handling is untouched. An unexpected
platform — no `O_NOFOLLOW`, not win32 — throws `ENOSYS` rather than degrading to
a plain open: this whole entry is about what a silent fallback costs.

**What the guard is, and how it goes red.** Three groups, and the third is the
one that keeps the fix from decaying:
1. the POSIX branch's flag is pinned through the injected `open` — dropping
   `| oNofollow` reds it, and reds the real planted-symlink case too;
2. the win32 branch is exercised **on every platform** by injecting
   `hasONoFollow: false`, so macOS/Linux CI proves the Windows path. Deleting
   the identity comparison reds one test; deleting the whole post-open check
   reds five. The symlink-PLANTING cases carry `SKIP_NO_SYMLINK` (the Windows CI
   account has no symlink privilege — entry 11), and the injected-lstat cases
   need no fixture, so the Windows runner still executes the branch;
3. a source sweep asserts neither file references `fsConstants.O_NOFOLLOW`,
   that neither imports an open-capable binding from `fs`/`fs/promises`, and
   that each calls `openNoFollow()` exactly N times. Leaving ONE of the six
   sites unconverted reds three assertions.

   That middle assertion is itself a worked example of cause 1. Its first form
   compared the raw `a, b as c` import entries against the string `'open'`, so
   `import { open as rawOpen }` read as the unrelated name `'open as rawOpen'`
   and passed — and because adding a NEW raw-open site removes no
   `openNoFollow()` call, the pinned count did not move either. A brand-new
   unguarded open evaded all three assertions of the sweep written to forbid
   exactly that, and only a mutation found it. It now judges the IMPORTED name
   rather than the local one, covers `open`/`openSync`/`promises`, and refuses
   a namespace or default import of either module outright — because a local
   alias is precisely what a named-import check cannot see through.

**Guard against it:** a platform-conditional CONSTANT is a silent no-op waiting
to happen — `undefined | x` is `x`, and nothing announces it. When a guard's
strength comes from a constant, assert the constant exists on the platforms that
should have it AND that the code still passes it; then give the platforms that
lack it an explicit branch, and make an unrecognised platform a refusal. And
when a security branch exists for one OS, put a seam in it so every OS's CI can
run it — a branch only Windows reaches is a branch nothing proves.
### 35. The containment check that could not see the filesystem it guarded — `#7354`

Entry 15's fix was right about **where** to check (the output, not the input) and
still could not close the hole, because it checked the output in the wrong
**process**.

Container `Glob` confines its results with `globMatchEscapesRoot`: a match is
refused if it begins with `/` or contains a `..` segment. Container `Grep` and
`Read` confine their `path` / `file_path` with `remapToContainerPath`: an absolute
path outside the mount, or a `..` that escapes it, is refused. Both are purely
LEXICAL, and both ran on the **host**. The filesystem they were reasoning about is
the **container's**.

So `esc/passwd`, where `/workspace/esc` is a symlink to `/etc` inside the
container, has no leading `/`, no `..`, and sails through every one of them:

```
IN   {"pattern":"esc/*"}          -> esc/passwd, esc/shadow      isError:false
IN   {"pattern":"*","path":"esc"} -> passwd, shadow              isError:false
```

The shape: **a guard asking a question about state it has no access to, and
answering it from the string instead.** The host cannot stat, realpath or readlink
anything in the container, so "does this path resolve inside /workspace" was not
merely answered wrongly — it was not answerable at that layer at all, and the
lexical check reads as a containment boundary precisely because it is spelled like
the host's (`confineGlobMatches`, which really does realpath every match).

Three things that made it survive:

1. *The residual was documented and therefore felt handled.* `docker-byok-session.js`
   carried a `RESIDUAL, tracked by #7354` comment naming the exact bypass. A known
   gap with an issue number attached looks like work in progress rather than a live
   hole — and `Glob` is auto-approved in `acceptEdits` via `ACCEPT_EDITS_TOOLS`
   while `Bash`, which owns this capability honestly, is refused a whitelist
   outright by `NEVER_AUTO_ALLOW`.
2. *The stub could not have caught it.* Every container test fed the dispatcher
   canned stdout. A canned reply is the test author's belief about what the
   container returns, so the pre-fix half of any red/green claim was an assertion
   about that belief. The fix's suite runs the daemon's actual `docker exec` script
   through a real `bash` against a real symlink tree, with `/workspace` rewritten to
   a temp dir: delete the resolution and bash genuinely hands back `esc/secret.txt`.
3. *Fixing the directory case invites walking past the file case.* The issue named
   symlinked DIRECTORIES. `/workspace/leak.txt -> /etc/passwd` is the same defect
   one field over and is covered by the same resolver — but only because it was
   looked for (project memory: `adjacent_field_wire_cap_pattern`).

The fix moves the question inside: a bash preamble resolves the path physically
(`cd -P` per directory component, a bounded `readlink` loop for a symlinked leaf),
compares it against the resolved workspace, and prints one of three sentinels. The
host refuses **any** reply whose first line is not one of them — an unparseable
container reply is an error, never "no matches". The lexical checks stay as the
first layer: they need nothing from the guest's userland, and the two are
independent (one reads the string, the other reads the filesystem), so this is not
the "two readings, one shared rule" pairing where agreement proves nothing.

One half of the fix re-created the shape in miniature and had to be paid for
separately. A Glob MATCH that resolves outside is withheld rather than refused —
`isError:false`, "No matches" — because telling the model "matched, but outside"
is an existence oracle on a tool `acceptEdits` auto-approves. That is the right
call for the model and the wrong one for the operator: the successful outcome of
the guard was byte-identical to the outcome of no guard at all, on the only path
where nothing else is observable. The container now counts what it withheld and
prints the count as a trailer the host strips and logs (`[container-confine]`),
so the guard firing has a trace. Counts, never paths — logging the names and
link targets would move the disclosure rather than close it. **A guard that can
only ever report success needs a channel that is not the caller's**; when the
answer cannot go to the requester, it still has to go somewhere.

**Guard against it:** when a guard's predicate names state — a file, a link, a
permission — ask which process can actually observe that state. If it is not the
process running the guard, the check is a spelling test, whatever its variable
names claim. And when a fake stands in for that other process, make the fake run
the real thing, or the red half of red-before-green is a fixture.

**Residual closed by `#7876`.** Container `Write` and `Edit` were left lexical by
the fix above, and they were the worse half: `{"file_path":"esc/hosts"}` WROTE
through the link, and `Edit` read it first with `cat`. The read resolver could not
simply be reused, because it needs the parent to exist and `Write` names paths
several levels short of existing, then `mkdir -p`s the gap. The fix is a
**deepest-existing-ancestor walk** (`__cx_resolve_new`, `'create'` mode of the
same preamble): peel components off the end until what is left exists, resolve
THAT physically, refuse unless it lands inside the workspace, re-append the
remainder (refusing any `..`, `.` or empty component in it), and have the body
create and write only under the resolved path, never the lexical alias. The one
line most likely to be written wrong is "exists". `[ -e ]` follows a link, so a
DANGLING link reads as absent: the walk steps past it, resolves only the
workspace, passes, and `>` then follows the link and CREATES its target outside.
The test is `[ -e ] || [ -L ]`, which stops on the link and hands it to the
resolver, where it is an escape or a failure but never a pass. The mutation that
drops `-L` reds exactly one test (the dangling LEAF), and nothing else in the
suite notices, which is why that test exists.

### 36. The catalogue whose comparison was a container check — `#8112`

`scripts/lint-argv-sinks.mjs` (`#7868`, entries 13/14's own lint) audits every
argv element that reaches `spawn`/`execFile` and isn't provably a constant:
guard it (shape 1), terminate it with `--` (shape 2), fuse it behind a fixed
`--flag=` prefix (shape 3), or name it in `AUDITED_SINKS`, the catalogue this
lint checks itself against. The catalogue entry for `DockerSession
._startContainer`'s image argument was `match: 'this._image'`, with a reason
explaining `this._image` is never client-supplied. The comparison that decided
whether an entry attested a finding was `catalogueKey.includes(c.match)` — a
containment test standing in for the equality test the reason actually argued
for.

Found reviewing `#8109`: replacing `this._image` with `this._image ||
this._userSuppliedImageOverride` passes the lint unchanged on `main`, because
the new expression *contains* the old one. The reason attached to the entry
was never re-evaluated against the wider expression — it couldn't have been,
since nothing about `.includes()` asks "is this still the same thing I
reasoned about?" A template literal wrapping the attested text
(`` `${attacker}${this._image}` ``) and string concatenation
(`attacker + this._image`) are the same hole from two other directions. In
`_startContainer` the `||` branch is dead today (the constructor guarantees
`this._image` truthy), which is exactly why no behavioural test could have
caught it — only the static lint could, and the static lint's own comparison
was the thing that let it through.

The fix (`catalogueEntryMatchesFinding`, `lint-argv-sinks.mjs`) replaces
`.includes()` with whole-expression equality: an entry's `match` must equal
the flagged element's own normalised text, not merely appear inside it. A
`match` may still legitimately span several call sites — `docker-sdk-
session.js`'s `this._containerId` entry covers 5 — but only because every
site carries that identical literal expression, verbatim, which is a
different claim from "contains it as a substring." Retrofitting this against
the live catalogue surfaced three entries that had been silently covering a
SECOND, differently-shaped expression by the same accident, harmlessly in each
case (`service.js`'s `taskName` entry was also absorbing `state.taskName ||
WINDOWS_TASK_NAME`, itself safe because it round-trips a file chroxy writes
and reads back — but attested by accident, not by the entry's own reasoning)
— each now has its own entry, so the catalogue's next reader sees what is
actually being attested at each site instead of inferring it from a
substring's reach.

**Related:** a wrapper that hides a sink's own argv construction behind an
opaque, same-file function trades element-level attestation for one opaque
call-site attestation — and #8109's first pass did exactly this to
`_startContainer` before review caught it, the same PR. See "Opaque wrappers
silently give up coverage" in `lint-argv-sinks.mjs`'s own header comment for
the mechanism and why it was reverted rather than kept.

**Guard against it:** when a catalogue/allowlist entry's `reason` argues about
a SPECIFIC expression, ask whether the comparison that consumes it can only
ever match that expression, or anything built around it. `.includes()`,
`.startsWith()` and a bare regex without anchors all answer "anything built
around it" — the same shape as entry 13's charset allowlist, one layer up:
there a character was let through with no check on position, here a substring
was let through with no check on what surrounds it.

**Residual closed by `#8126`, found reviewing this very fix.** The TEXT half
above was replaced with equality, but the SITE half — the ` [[<site>]]`
suffix an entry can use to pin a bare-text match to one specific call
site — was still compared with a plain `f.site.startsWith(sitePrefix)`, the
exact shape the paragraph above names as the same failure. The site string is
`${functionName}#${calleeLabel}#${callOrdinal}#${index}`, and `SPAWN_APIS`
(the lint's own callee roster) contains two literal-prefix pairs:
`spawn`/`spawnSync` and `execFile`/`execFileSync`. An entry pinned to
`fn#execFile` (the documented callee-only shorthand) therefore also matched
an unrelated `fn#execFileSync#0#N` finding sharing the same flagged TEXT but a
different callee and a different real value — reproduced directly against the
real lint, not hypothetical. The fix requires a FIELD BOUNDARY immediately
after an unterminated prefix (the next character must be the site's own `#`
delimiter, or the prefix must be the whole site): `execFile` no longer
matches `execFileSync`, and an ordinal `1` no longer matches `10`, because
neither is followed by `#`. Not live-exploitable against the catalogue this
PR shipped (the only site-scoped entries, `claude-tui-session.js`'s
`_spawnPty` trio, have no second callee in scope to collide with) — a defect
in the matching primitive itself, caught before anything relied on it.

### 37. The no-op assertion that allowed every key it had seeded — `#7531`

The store-core contract harness (`packages/store-core/src/contract-fixtures/`)
drives each wire message through both clients' adapters and checks the result
against a fixture's `expect`. A fixture that declares `noop: true` asserts the
handler changed nothing. The assertion was: no flat writes, no added messages,
and, per session, no key outside `{ sessionId, messages, ...Object.keys(seeded) }`.

That last allowlist is built from the keys the fixture itself seeded. So the
check answered "did the handler ADD a field?" and never "did the handler CHANGE
a field?" — and a fixture can only exercise a handler through state it has
seeded, which is exactly the state a mutated handler overwrites. The two
outcomes, "left untouched" and "rewrote the seeded value", were the same
observable result: green.

Found while hardening `#7518`: a mutant relaxing `typeof msg.isBusy !==
'boolean'` to `msg.isBusy === undefined` made `session_activity` write
`isIdle: !'yes'` onto a session seeded with `isIdle: true`. The handler's unit
test went red. The `noop` fixture written to kill that mutant stayed green. The
`#7518` fixtures were switched to explicit value assertions, which killed both
mutants but left the harness hole open for every other `noop` row. That is
entry 11's relative one step along: not a check broken enough to satisfy its own
adversarial tests, but a check whose allowlist was derived from the thing it
was checking (entry 21's shape, at the scale of one assertion).

The fix (`assertExpectation`, `contract.test.ts`) builds the session baseline
the adapter built — `{ sessionId, messages: [], ...seed }` — and asserts every
baseline key still deep-equals its seeded value, keeping the added-key check
for the opposite miss. It also asserts a seeded session still EXISTS: the loop
over `result.sessions` could never visit one a handler had removed.

Run against every existing `noop` expectation (plain and per-client `divergent`) it found none resting on the hole, so no
fixture changed meaning. The three `#7518` rows that were workarounds went back
to `noop: true`.

**Proof.** Driven mutation stubs in `contract.test.ts` ("noop fixtures see a
same-key overwrite") cover an overwrite to a different value, to a falsy
value, of a deep value, an added key, a removed session and a rewritten shell,
each paired with a control that passes (a `noop` that denied everything would
satisfy every `toThrow`). On the real handler: the isBusy-coercion mutant left
the contract suite green under the old assertion (130/130) and reds the truthy
and falsy rows under the new one. The active-session-fallback mutant was
caught by the old assertion only through the dashboard's flat mirror
(`expected no flat writes`); the app-side run was green, and under the new
assertion the app run fails on the overwritten `isIdle` first.

**The fix was half a snapshot (`#8399`).** It compared each seeded value against
the fixture's `init`, but `makeClientEnv` built the session with a shallow
spread, so a NESTED seeded value (`activeTools`) was the same object on both
sides: a handler that pushed into it moved the seed with it and the comparison
read a value against itself. `toEqual` also treats `{ a: undefined }` as `{}`,
so a deleted key seeded as `undefined` was invisible. The harness now deep-clones
each seed into the session and takes a `structuredClone` of the sessions before
any handler runs (`AdapterResult.seeded`); `noop` compares that snapshot with
`toStrictEqual` plus an own-key check each way. Replacing a seeded value with an
equal but distinct object stays green on purpose: value equality is the contract.

The comparison can still go vacuous (41 of the 49 `noop` expectations seed no
session field, so a loop over nothing is the normal case), so one test sums the
seeded fields each `noop` row actually compared against a count read off the
fixtures' own `init`, and fails on any row where they differ or the total is zero.

**Proof (`#8399`).** Driven stubs: an in-place push into a seeded array, an
in-place delete of a seeded `undefined` key, `undefined` written onto an unseeded
key, a value differing only by an `undefined` property, a lost snapshot, a
phantom session; controls: untouched, and an equal-but-distinct replacement.
Mutants: no seed clone (2 red), snapshot aliasing the live sessions (14 red),
`toEqual` for `toStrictEqual` (1 red), own-key check removed (1 red), empty
snapshot (red across the fixture loop), gained-key check removed (3 red).

**Guard against it:** when an assertion's allowlist or baseline is computed
from the fixture's own inputs, ask what a mutation of those inputs would look
like to it. A no-op check should compare against a snapshot of the starting
state, not against the vocabulary of the starting state — and the snapshot must
share no object with the state the handler can reach, or it is a second name for
the thing being checked.

### 38. The reaping assertion that searched for a name the fixture had given up — `#9088`

`scripts/__tests__/run-with-timeout.test.sh` has two cases that exist to show a
TERM-ignoring command is actually gone after `run_with_timeout`'s bound and KILL
escalation, not merely that the call returned 124 in time (real backend, and
the forced perl fallback). Each claimed "no leftover process" and checked it
with `pgrep -f "$term_script"`: the fixture's path.

The fixture was:

```bash
#!/usr/bin/env bash
trap '' TERM
exec sleep 40
```

After the `exec`, the process's argv is `sleep 40`. The path matched nothing
whether the process was alive or dead, so "no such process" and "a process this
search cannot see" were the same answer, and the guard's only observable
outcome was pass. The search key was a property of the subject (its argv) that
the subject itself replaced before the search ran.

Found while validating `#8579`'s fixture-allocation fix: a control run with a
stand-in wrapper that kept the exit-code contract (the command's own code, 124
at the bound) and reaped nothing still passed both cases. Measured on macOS per
the issue: the original harness exited 0 with `passed: 12  failed: 0` while
both fixture pids were still alive as `sleep 40`. The same stand-in with a
fixture that did not `exec` made both cases fail, so `pgrep` worked; the key
was what was wrong. A regression in either escalation path (GNU `timeout -k 10`
or the perl grace-then-KILL loop) that returned 124 without ending the process
would have shipped green. Two of the twelve passes were not evidence of reaping.

Deleting the `exec`, or matching a different argv substring, would only have
moved the problem: the key would still belong to the thing being observed.

The fix (`#9090`, test-only; `scripts/lib/run-with-timeout.sh` unchanged)
replaces the search with identity plus observation:

- the fixture writes its own pid to `<fixture>.pid` after it starts ignoring
  TERM, and a record that is missing, unreadable, not exactly one
  newline-terminated line, or not a plain pid FAILS the case;
- liveness is observed for that pid with `ps` and `kill(pid, 0)` together, in a
  bounded wait of up to 25 looks 0.2 s apart; "gone" and "zombie" pass,
  "present" and "unknown" (including the two observers disagreeing) fail. A
  zombie passes because a `Z` row has terminated and is only waiting to be
  collected; once the bounded call has returned, its parent is whatever adopted
  it, so a lingering one describes the host's init, not the wrapper (the harness
  passes it with a "has NOT been collected" note);
- the harness sends no signal and uses no `pgrep`/`pkill`/`killall` pattern;
  a surviving fixture is released by removing its own file;
- a fixture that ends on its own writes `<fixture>.ended`, and a pid that ended
  with that marker fails, because the wrapper did not end it.

**Proof.** Per the PR: with a wrapper that returns 124 and reaps nothing, the
original harness exits 0 with both fixtures alive, and the modified harness
exits 1 with exactly the two liveness cases red, naming the pids the stand-in
started. An identity never written, malformed or unterminated also goes red. A
reviewer ran a stand-in that returns 124 and reaps nothing on Linux (Debian 12,
bash 5.2, procps 4.0.2): both liveness cases went red there, and so did other
cases, the passthrough-rc ones, which an always-124 stand-in breaks by
construction. The entry's writer did not re-run any of these.

**The fix's first revision carried a second instance, caught in review before
landing.** Its "terminated" branch accepted a `Z` row from `ps` before checking
that `ps` had succeeded or had listed the asking process, so a failing or
partial `ps` could pass the case. That is the same shape one layer down: a
"cannot observe" outcome and a "terminated" outcome reading alike. The merged
probe counts nothing `ps` prints unless it exited 0, every line is one
well-formed row for one of the two pids asked about, and the harness's own pid
is among them. Asking about the harness in the same call is what makes a `ps`
exit status meaningful: a `ps` able to look exits 0 even when the fixture is
gone, so a failing, silent or partial one is "unknown", not "gone". The PR
records this as tested on macOS, with the reviewer's Linux run confirming it
for procps.

**Guard against it:** when a check looks for a thing by a property of that
thing, ask whether the thing controls that property. A process can replace its
argv, a file can be renamed, a record can be rewritten: the search then reports
"not found" for a subject that is still there. Identify the subject by
something it cannot change out from under you (a pid it recorded, a handle you
hold), and make "could not identify" and "could not observe" fail, never pass.
The same holds for the observer: one that cannot tell "absent" from "unable to
look" reports the same outcome for both.

### 39. The measurement torn down before the observation it waited for — `#7041`

`packages/server/tests/bounded-regex.test.js` has a case that runs each
adversarial pattern in `CORPUS` through the bounded matcher and checks the
daemon "stays responsive": a `setInterval` heartbeat on the test's own thread
records `worstGap`, the longest gap between ticks, and the case asserted
`worstGap < 250`. The point is that a match which ran inline would hold the
event loop for seconds, and the heartbeat would see it.

It could not see it. The test cleared the interval immediately after
`await matcher.test(...)` returned. If the match had run on the main thread and
blocked the loop, the tick that would have recorded the block was overdue, but a
timer only fires in the next timer phase. The `await` resumed as a microtask,
ahead of that phase, and `clearInterval(beat)` cancelled the overdue tick before
it ran. A blocked loop and a free loop therefore both left `worstGap` at a few
milliseconds. The assertion had a threshold and a message, and no input that
could exceed the one: success and not-checking were the same outcome.

The heartbeat was not the only thing in that loop that timed the match. The
test also took `Date.now()` before and after the call and asserted
`took < 1000`, which would have caught an inline match by a different route. That
absolute elapsed-time ceiling is the flake class `#7041` was filed to remove, and
`#9466` removed it along with its siblings. That made the heartbeat the only
detector for "the matcher blocked this thread", and the only one that was inert.
This entry is not a claim that the case was always unguarded: it is that the
measurement meant to survive the removal had never been able to fail, which
nothing showed while a second assertion happened to cover for it.

The fix (`#9466`, test-only) makes the heartbeat able to fail by changing the
order of teardown; loosening its threshold is not what fixed it:

- after the match resolves, the test yields one timer turn
  (`await new Promise((resolve) => setTimeout(resolve, 10))`) before the
  heartbeat is read, so an overdue tick runs, and records its gap, first;
- `clearInterval(beat)` moves into a `finally`, so a throw from the match cannot
  leak a 5 ms interval into the runner;
- `worstGap` is kept but loosened from 250 to 1000: it is now a generous smoke
  check beside the structural proof. Elapsed time is no longer asserted per
  pattern: `matched === false` and the `timeouts` counter after the loop are the
  structural proof the deadline ended each match.

**Proof.** With the matcher forced to run inline
(`chain.then(() => new RegExp(source, 'i').test(str))` in place of `run()` in
`bounded-regex.js`), and the case run alone under `--test-name-pattern`:

- the post-`#9466` test fails on the first pattern (`.*a.*a.*b`) with
  `.*a.*a.*b: event loop was held for 1344ms` (the PR measured 2591ms on its
  host) and exits 1;
- the pre-`#9466` test also fails, but on `.*a.*a.*b took 1343ms`, the
  `took < 1000` assertion, not the heartbeat;
- the pre-`#9466` heartbeat on its own (`took` removed, no yield) never goes red:
  it records no gap on the first pattern, moves on to the catastrophic
  `^(a+)+$` patterns, runs them inline, and is killed by `gtimeout` (rc 124);
- with the matcher and test restored, the file passes 10/10, rc 0.

Running the whole file under the inline mutation hangs, because other cases also
run catastrophic patterns; that is why the proof uses `--test-name-pattern`.

**Guard against it:** when a check measures something that happens later (a
tick, a callback, a finalizer, a write), ask what is ordered between the
measured event and the moment the measurement is read or torn down. A
microtask continuation runs before every pending timer, so a probe cleared
there has observed nothing the scheduler owed it. Yield to the phase the
observation lives in before reading or cancelling the probe, release it in a
`finally`, and prove it can go red by forcing the thing it watches for (here:
run the match inline) rather than by trusting that a wide threshold would
trip. A check that removes a sibling assertion needs the same question asked
of what is left standing.

### 40. The suite that reported `not ok` and exited 0 — `#7739`

This entry **inverts the rule the rest of this repo teaches.** `AGENTS.md` says
to check the exit code, not the output, because `cmd | grep -c FAIL` reports
`grep`'s status and a green-looking summary can lie. Here the exit code is the
signal that lies and the `not ok` line is the only truth.

A `describe` body that throws while it is being **defined** (a hook that was
never imported, an undefined helper, a bad destructure, a TDZ read) is printed
as a suite-level result and nothing else:

```
not ok 2 - suite whose BODY throws at definition time
# tests 1
# suites 2
# pass 1
# fail 0
# cancelled 0
EXIT = 0
```

The suite's tests were never registered. `# tests` does not count them, `# fail`
is 0, `# cancelled` is 0 (unlike a throwing `before()`, `#7648`), and the runner
exits 0. Every machine-readable signal is green. Measured on node v22.23.2 with
two committed fixtures: a missing `beforeEach` import and a call to an undefined
helper. It was found by accident in `#7738`, where two tests silently never ran.

It is the same family as `#7400` (results dropped, exit 0) but a different
mechanism: there the tests ran and their results were lost; here they were never
registered, so a floor on `# tests` cannot see them either (the floor would have
to be the exact count, which is the hardcoded-list-beside-a-growing-set cause).
A lint for a missing hook import would cover one spelling of the class (the
"wired to only some of its callers").

**The guard:** `scripts/lib/assert-test-count.mjs`, which already fronts every
`node --test` package script, now fails when the output holds a real `not ok`
result line with no `# TODO` / `# SKIP` directive while the summary says
`# fail 0` and `# cancelled 0`. A genuinely failing test makes `# fail` positive
and is still reported by the existing path with its existing message. It
matches only result lines (`^\s*not ok <n>`), skips diagnostic YAML blocks, and
cannot be forged by a test name (the runner escapes `#` in names; a test's own
stdout is prefixed `# `). `packages/protocol`, the one package that ran
`node --test` bare, now goes through the wrapper too (`--min 650`, live 738).

**Proven red:** both fixtures exit 1 through the wrapper while bare
`node --test` exits 0 (a PREMISE case asserts the latter, so a Node that fixes
this says so). Removing the check turns seven harness cases red in about 13 s;
dropping the directive exemption, the YAML skip or the line anchor each turns a
control red. The fixtures are committed so the guard cannot be satisfied by
zero rows.

**Fail-safe edges (review rounds):** a diagnostic block opened with `---` and
never closed would have hidden every later line, so output that ends inside a
block now fails too ("unterminated TAP YAML diagnostic block"), and a result
line at the block's own indent or shallower ends it. On real node 22 output
neither fires: quoted text sits at least two columns deeper than `---`, and a
complete run closes every block (measured in review with failing and TODO
tests whose messages quote TAP lines; the server suite's 28,692 tests and
protocol's 738 then ran through the guard with neither firing). CRLF output is
handled; the `\r?\n` split is belt-and-braces, since `\s` already absorbs `\r`.

**Not covered (open):** the wrapper reads TAP only (`# tests`); a CI step that
runs a test file raw, or pipes a non-TAP reporter, is outside it. Exposure on
merge was zero: four `scripts/__tests__` files import `node:test` and none
defines a `describe` suite. Three of them (`updater-feed`, `report-coverage`,
`blocked-report`) already reach the wrapper through `tee` and `--min`; the
fourth, `check-project-rules`, runs raw with `test()` only. The other raw steps
are hand-rolled harnesses with their own exit code. A skipped suite
(`{ skip: true }`, `describe.skip`) is out of scope by design: its body is never
evaluated.

**Guard against it:** when a rule says "trust signal X over signal Y", find the
case where X is the liar and write that case down next to the rule.

### 41. The spy that was removed before the thing it counted could happen — `#9560`

`byok-tool-executor.test.js` guarded "an abort before the walk starts reads no
directory" by spying `opendir` and asserting 0 calls. Measured against the
mutant it was written for (the abort applied only after `walkGlob` resolves) it
stayed green: `runGlob` returns on abort without waiting for its walk, so the
test restored the spy before the orphaned walk ever reached `opendir`. The count
was 0 because nothing had been counted yet, not because nothing was read.

The same global spy also went red the other way: an earlier test's orphan landed
its `opendir` after the next test had installed the spy (ubuntu CI, and a loaded
local full run), so the test failed with "read 1" for a walk it did not own.

**The fix (#9563):** an inert-by-default tracking seam lets the test settle every
in-flight walk before installing the spy and again before removing it, so the
count covers the walk to its end and no foreign walk. The mutant now reads the
tree inside the spy's lifetime and fails ("read 1"); a regression pair parks a
real orphan on a gate to prove both directions.

**Guard against it:** when a test counts calls to prove something did not
happen, make sure the counting window outlives the work, and prove it by
running the mutant that does the work late.

## Contributor instruction reference: recurring causes

Every guard in `docs/false-safety-guards.md` passed unit tests, lint, typecheck
and CI — continuously, for months in some cases — because **success and
not-checking were the same observable outcome** (entry 11, `#7273`, is that
inverted: a check so broken it satisfied its own adversarial tests). Test
suites cannot find this class, because the green is real and the *coverage* is
what is wrong.

**Don't put a count here.** This sentence used to carry one, and the catalogue
had already grown past it twice before anyone noticed — a hardcoded number
beside a growing set, which is the first cause below. The catalogue says so
itself: consult the entries, not a tally that is stale the moment one merges.
The recurring causes:

- a hardcoded list next to a set that grows, even one in CI config that no repo check reaches (`#7192`, `#7197`, `#7267`, `#7270`)
- "cannot check this" silently treated as "nothing to check" (`#7195`, `#7210`)
- a precondition that is false, so the body never runs and the job is green (`#7184`, `#7198`)
- testing the source tree when the artifact is what ships (`#7189`)
- a guard wired to only some of its callers (`#7262`)
- a check that denies *everything*, so its negative tests pass with the check deleted (`#7273`)
- a validated value parsed under a different grammar downstream: a pathspec, revision, glob or shell word (`#7281`)
- a guard whose comment promises a stronger check than its code performs (`#7290`, `#7291`)
- a real defence against the *neighbouring* class mistaken for cover: quoting stops the shell, not the spawned program's option parser (`#7295`)
- a guard that HANGS instead of failing, so its two states read as green and "flake" (`#7340`)
- a guard whose precondition a NEIGHBOURING loop falsifies, so the branch is never reached (`#7399`)
- the TEST RUNNER dropping results while `# fail 0` and exit 0 (`#7400`)
- a coverage test whose EXPECTATION is derived from its own subject (`#7424`)
- a filter whose terms match NOTHING, so zero rows satisfy the gate; ask the same of every tool a gate shells out to (`#7503`, `#7540` review)
- a roster checked in only ONE direction (`#7199`, `#7216`, `#7544`, `#7639`)
- a test suite that runs in NO job (`#7504`)
- a guard that asserts its subject's SPELLING because nothing can execute the subject (`#7646`)
- a hand-rolled harness that reports success over ZERO cases (`#7653`)
- a search keyed on a property the subject itself changes (`#9088`)
- a probe cleared before the observation it waits for can run (`#7041`)
