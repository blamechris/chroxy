# The Permission Floor — Protected Paths and Secret Reads

Chroxy's permission engine has one hardcoded **floor**: however lenient the mode or
the rules, a path-carrying tool aimed at a **repo-control / agent-config directory**
or a **secret file** must not be *silently* auto-approved. It falls through to the
interactive prompt instead.

This mirrors Claude Code's own "always ask" behaviour (desktop parity). Introduced in
#6794 (write floor) and #6803 (secret-read floor); extended to the hook-routed
providers in #7004.

> **A floor forces a PROMPT. It is never a deny.** All it does is *remove a
> short-circuit*. A `deny` rule still denies (the floor never widens access), and if
> the prompt path then auto-denies on no-client/timeout, that is the pre-existing
> fail-closed behaviour. Because the cost of a false positive is one prompt — never
> lost access — every ambiguous case resolves toward "floored".

## 1. What is floored

| Target | Read floor (`Read` / `Glob` / `Grep`) | Full floor (every other path-carrying tool) |
|---|---|---|
| `.env`, `.env.*` | floored | floored |
| `id_rsa` / `id_dsa` / `id_ecdsa` / `id_ed25519`, `.npmrc`, `.pgpass`, `.netrc` | floored | floored |
| `*.pem`, `*.key`, `*.p12`, `*.pfx` | floored | floored |
| `.git/config`, `.git/credentials`, `.config/git/{config,credentials}`, `.claude/settings*.json` | floored (credential-dense) | floored |
| Anything else inside `.git/`, `.claude/`, `.vscode/`, `.config/git/` | **not** floored — reading a single config file is benign (a `Grep` *rooted at* one of these directories is judged separately, see §1b) | floored |
| `.mcp.json` (any depth) | **not** floored | floored |
| Ordinary files inside one of Claude Code's own worktrees, `<cwd>/.claude/worktrees/<name>/…` | not floored | **not** floored — the worktree is a workspace root (#8741, below) |
| `<claude config dir>/sessions/*.key` (the `*.key` rule above, in the configured directory), and a `Grep` / `Glob` rooted at that `sessions/` directory itself | floored | floored |
| Anything at or below `/tmp/cc-socks` or `/private/tmp/cc-socks` (Claude Code's inbox sockets), in any letter case | floored | floored |
| Chroxy's per-session control files: everything at or below `<os.tmpdir()>/chroxy-claude-cli`, `chroxy-claude-tui` or `chroxy-byok`, at any depth, except the `attachments/` subtree of a session directory directly below a base (a claude-tui session's `attachments/<message>/…`), which is judged like any other path. Names are compared in canonical form (case and Unicode variants are the same name), the exempt `attachments` name without the stripping that turns `attachments.` or `attachments:x` into it; a name with no canonical form computed floors. A `Grep` / `Glob` rooted at or below a base outside `attachments/`, and a `Grep` rooted above a base | floored | floored |
| The Chroxy config directory (`~/.chroxy`, or `CHROXY_CONFIG_DIR`) at any depth, except inside a session worktree there (`worktrees/<id>/…`, `orchestration/worktrees/<id>/…`), and a `Grep` rooted above it, whatever its `glob` (a `Glob` there lists names only and is not judged) | floored | floored |
| Chroxy's installed `hooks/` directory (the permission hook) | not floored | floored |
| Ordinary project files | not floored | not floored |

Matching is per path segment, on the target **resolved against the session cwd** —
with a second, symlink-following pass that walks the target component-by-component
the way `open(2)` does, so a symlinked parent or a `..` after a symlink cannot escape
the floor (#6851/#6921/#6928). Any resolution error (`EACCES`, `ELOOP`, a
pathological depth) is treated as **floored**.

**The work per target is bounded.** A path-tool target longer than 4096 UTF-8 bytes
(`FLOOR_MAX_TARGET_BYTES`) or with more than 256 components
(`FLOOR_MAX_TARGET_COMPONENTS`; `/`- or `\`-separated, `.` and `..` included) floors
before it is resolved, on both floors and for every path field and `changes[].path`
member.

One call is bounded as a whole too. It floors when it carries more than 1024 path
targets (path fields and `changes[]` members together, whatever the members hold;
`FLOOR_MAX_CALL_TARGETS`), more than 16384 components across them
(`FLOOR_MAX_CALL_COMPONENTS`), more than 262144 UTF-8 bytes across them
(`FLOOR_MAX_CALL_BYTES`), or when its targets' symlink-resolving walks together walk
more than 16384 components (`FLOOR_MAX_CALL_WALK`, those a symlink adds included).
A path name longer than 255 characters floors (`FLOOR_MAX_NAME_LENGTH`), and so does a
call whose targets, and the paths they resolve to, hold more than 65536 characters of
distinct non-ASCII names (`FLOOR_MAX_CALL_CANONICAL`); characters here are UTF-16 code
units. Every name is compared in canonical form, and a non-ASCII name is the costly
one to fold; a resolved path's directory names and symlink text count toward this
budget, though not toward the call's byte count. A thousand files with 60-character
non-ASCII names stay under it. Of the call's budgets, the component budget (checked
before any walk) is the one a very large patch reaches first: about 960 absolute paths
of 17 components each.

Measured on 573,681 real paths (a checkout with its `node_modules`, `~/work`, and a
home directory's documents, notes and application data), the deepest had 21
components and the longest was 335 bytes, so no real path reached any bound. A valid
but extreme path still can: 257 components however short, or a Windows long path over
4096 bytes, floors.

The shared component-wise walk is bounded too, for every caller: it stops with
`ENAMETOOLONG` once it has walked 1024 components (`COMPONENTWISE_MAX_COMPONENTS`,
those a symlink adds included) or its resolved path passes 16384 characters
(`COMPONENTWISE_MAX_PATH_LENGTH`). The floor counts that as floored, and BYOK file
operations and the instruction-file policy refuse it, so 1025 components however
short, or a Windows long path over 16384 characters, is refused there. The Grep
`glob` analysis keeps its own bounds (below).

Each segment is checked twice, and a match in either floors: as written
(lowercased), and in a canonical form (`segmentName`, then `canonicalName`). The
canonical form drops anything from a `:` on and any trailing dots or spaces, then
folds the name wider than lowercase: compatibility forms decomposed and combining
marks removed, then each character lower-, upper- and lower-cased again (a capital
or small sharp s becomes `ss`). A few shapes floor without a name comparison:

- on both floors, a segment whose name, after the same `:` and trailing drop, is in
  the 8.3 short-name form: up to six characters, `~`, digits and an optional
  extension of up to three (`GIT~1`, `SETTIN~1.JSO`, `GIT~1./config`).
  `chunk~87fd721f7.js`, `vendors~main.js`, `abcdefg~1` and `a~1.json` are not in
  that form;
- on both floors and on POSIX, a target holding `\`, or a symlink met while
  resolving it whose target holds one. The walk refuses such a link, which every
  caller of the shared resolver treats as a failure;
- under the full floor, an existing target with more than one hard link.

Measured on 643,198 path segments (a checkout with its `node_modules`, a home
directory's documents and application data), none of the name shapes above occurred,
and no name folded onto a protected name it did not already match. Hard links are
rarer still in a checkout, though not absent: in this repository's `node_modules`, two
installed binaries have more than one link, so a write to either prompts. One known cost is on Windows: a target outside the cwd is
scanned as its absolute path, so an absolute path that itself holds a short name
floors. A target under the cwd is scanned relative to it, so a cwd spelled with short
names costs nothing. The OS temp directory is the exception: when it is reported with
short names (`C:\Users\RUNNER~1\…`), a target that begins with that spelling (on Windows, in any ASCII case) is
judged in the spelling `realpathSync.native` expands the temp directory to, and also as
given, under every rule except the short-name one; it floors if either spelling does.
The per-session temp bases, the Chroxy config directory and the installed hooks
directory are matched in both spellings. Only the temp directory's own names are
expanded; a short name below it still floors. If the expansion fails, the
written spelling is judged as it is (and floors), and the temp bases are matched in
their written and resolved spellings only.

**Claude Code's own worktrees are workspaces, not agent config (#8741).**
`EnterWorktree` and `claude --worktree <name>` check a worktree out at
`<repo>/.claude/worktrees/<name>/`, inside the very `.claude/` the full floor
protects. Matching `.claude` at any depth forced a prompt for every edit in such a
worktree; under Auto nobody answers, so each one cost the 300 s timeout and the
agent then made the same edit through `Bash`. The #6794/#6806 framing already
covered a worktree used *as* the session cwd; this covers one *below* it.

A target strictly inside `<cwd>/.claude/worktrees/<name>/` is scanned from `<name>`
down. The `.claude` and `worktrees` above the worktree are not counted; everything
inside it is: its own `.claude/settings*.json` and `.claude/commands/`, its `.git`
gitlink and `.git/config`, `.env*`, keys, `.vscode/`. The carve-out is narrow on
purpose, and each condition that fails falls back to the full scan:

- **At the cwd's own root, one level deep.** `sub/.claude/worktrees/…` and a
  worktree nested inside a worktree keep their `.claude`. A target that escapes the
  cwd is scanned as an absolute path, as before.
- **Under `.claude/worktrees` exactly, as Claude Code spells it.** Other
  `<dir>/worktrees/` or `.claude/<dir>/` shapes (`.git/worktrees/`,
  `.claude/skills/<s>/`) keep the full scan.
- **`<name>` is one path component** of `[A-Za-z0-9._+-]` that starts with a
  letter, digit, `_` or `-`, so `.`, `..`, `.claude`, `.git` and `.env` are never a
  root. Claude
  Code writes a `/` in a worktree name as `+`, so `feature/auth` is the directory
  `feature+auth`. `<name>` itself is still scanned, so a secret-shaped name floors.
- **Plain names only.** Split on the platform separator, every component of the
  target below the cwd is ASCII letters, digits, space or `._-@+()[]$`, and none
  ends in a dot or a space. A path with any other component keeps the full scan; it costs a
  prompt, not access.
- **Strictly below `<name>`.** The root itself, and anything directly in
  `worktrees/`, stay floored.
- **No `..` in the target, and no symlink on the path.** `.claude`,
  `.claude/worktrees` and `<name>` must be real directories by `lstat` (not a
  symlink, not missing, not a file; any error floors), which is Claude Code's own
  precondition for creating a worktree, and no existing component below them may
  be a symlink. The carve-out is decided once, on the path as written, and the
  symlink-resolving pass keeps it only when its resolved path is that same path.
  So a path that reaches or leaves a worktree through any symlink keeps the full
  scan: a link inside the worktree (into `.claude`, into another worktree, or to
  an ordinary place outside `.claude`), or a link in the cwd itself
  (`wt -> .claude/worktrees/a2c`). So does a target spelled with `..`.
- **Hard links.** An existing target with more than one hard link floors under the
  full floor, as anywhere else (see above).

`tests/permission-floor-claude-worktree.test.js` builds these topologies on disk,
`tests/permission-floor-claude-worktree-resolved.test.js` pins the same-path
condition, and the parity matrix runs the worktree rows through both pipelines.

A tool's targets are read from `PROTECTED_PATH_INPUT_FIELDS` (`file_path`, `path`,
`notebook_path`) plus each `changes[].path` member (codex `apply_patch`, #6805/#6828).
A tool carrying none of those — `Bash`, `Task`, `WebFetch`, `WebSearch` — cannot be
floored: command-shaped access is out of scope for a *path* floor.

**A third category the two above do not name** (#7341): a tool that carries a listed
field *and* an unlisted field which determines its actual reach. `Glob` has both — its
`path` is floored and fully confined, while its `pattern` decides what the tool
actually reads and is not a member of `PROTECTED_PATH_INPUT_FIELDS`. Reading the list
alone would put `Glob` in the "covered" column; it was reading `~/.ssh/*` on main.

`pattern` was deliberately **not** added to the list, and the reason needs to survive
here rather than in a merged PR description: the field name is shared across tools, and
`Grep`'s `pattern` is a **regex**, not a path. Flooring it would false-deny ordinary
searches. Containment for `Glob` therefore lives at the tool, not in the floor —
`globPatternEscapeReason` for the error message, and confinement of the **results**
(`confineGlobMatches` on the host, `globMatchEscapesRoot` in the container) for the
actual boundary. When auditing whether a tool is covered, ask what the tool *reads*,
not which of its fields the floor happens to scan.

**`Grep`'s `glob` IS floored (#7978)**, because asking what `Grep` reads gives a
different answer than it does for `Glob`. Every Grep Chroxy fronts runs ripgrep, and
ripgrep's include globs **override its ignore rules**: `--glob=.env` reads a
gitignored `.env`, and so do `*`, `**`, `sub/*` and `*env*`. Claude Code's Grep always
passes `--hidden`, so `.gitignore` is the only barrier, and a glob walks through it.
`*.json` is the everyday case: it reads the `.claude/settings.local.json` that Claude
Code gitignores by default. So `Grep({ path: 'src', glob: '.env' })` read secret
*contents* while the floor, scanning only `path`, answered "not floored".

`isFlooredTarget` now also floors a `Grep` whose `glob` can select a secret, in either
of the two ways executors read the field. Claude Code splits it on whitespace and
commas; the BYOK executor passes it whole.

**Only a small grammar is analyzed; everything else floors.** The analyzed grammar is:
- ASCII letters, digits, `. _ - / !` and whitespace;
- `*`, `**` and `?`;
- `{a,b}` groups that hold at least one comma.

Everything else floors unanalyzed:
- a `[...]` class;
- a `\` escape;
- an empty or single-alternative brace (`{.env}` is a real alternation to ripgrep);
- a stray brace;
- any non-ASCII character (ripgrep trims trailing U+0085, which JavaScript's `\s`
  does not match).

The first revision tried to model ripgrep's globset in full. Its review found four
places where the two disagreed, and a fuzz against real ripgrep got about 30% of
secret-reading globs through. So the parser recognizes a grammar instead of imitating
one. The rule inside the grammar, in `permission-floor.js`:

| A glob floors when it can match… | Examples |
|---|---|
| an exact secret path: the floor's names, the credential-config files, and common real-world names (`.env.local`, `server.pem`, …), however it gets there | `*`, `**`, `sub/*`, `.env`, `*env*`, `*.json`, `*test*`, `privkey*` |
| a `.env.<tail>`, `<stem>.pem/.key/.p12/.pfx` or `.claude/settings<mid>.json` name, **if** some character of the defining part (`.env`, the extension, the skeleton) is matched by something other than `*`/`**` | `.e?v.*`, `.env.????`, `?.pem`, `*v.*` |

Not floored: `*.ts`, `*.{ts,tsx}`, `src/**/*.py`, `*.md`, and any `!`-exclusion. A
glob over 1024 characters, one that splits into more than 32 pieces, one that expands to
more than 64 brace alternatives or 4096 characters, or one that exhausts a 1,000,000-state
search budget (a crafted glob otherwise reached 71ms on the event loop) floors without a
full analysis. A trailing `/` is dropped before the anchoring decision, as ripgrep drops
it, so `.env/` is read as `**/.env` (the directory it re-includes).

**The accepted residual:** `*.ts` can match `.env.ts`, a name this floor counts as a
secret, but only by letting `*` absorb all of `.env`. A strictly sound rule would floor
every extension filter and prompt on nearly every globbed Grep in a lenient mode.
What gets through is an extension or stem filter aimed at a *gitignored* secret with an
unusual name. The same mechanism reaches a *directory*: `{*.d,*.conf}` re-includes a
gitignored `.env.d/` and reads its `app.conf`. `tests/permission-floor-grep-glob.test.js`
pins both, checks the matcher against real ripgrep on a fixture of gitignored secrets,
and runs a seeded differential fuzz against ripgrep: any generated glob that makes
ripgrep read one of the exact secrets must floor.

Two neighbours stay unfloored, on measurement rather than oversight. Grep's `type` is
not inspected, because ripgrep's type filters **respect** `.gitignore`: `-t sh` does not
read a gitignored `.env`, though the `sh` type lists it. `Glob`'s `pattern` is not
inspected either, because it returns names and never contents.

The hook-routed pipeline needed its own change: a `Grep` need carry no path field, so
`permission-hook.sh`'s byte-level pre-filter also probes on the tool name of every
`GLOB_SELECTOR_FLOOR_TOOLS` member, and a test fails if the two drift apart.

**And ask which process can see the filesystem the answer depends on** (#7354). Every
check named above runs on the **host**, and for the container provider the paths belong
to the **container**. A lexical rule cannot see a symlinked directory inside
`/workspace`, so `{"pattern":"esc/*"}` and `{"path":"esc"}` — with `/workspace/esc ->
/etc` in the guest — were both spotless to `globMatchEscapesRoot` and to
`remapToContainerPath`, and both read the image's `/etc`. Container `Glob`, `Grep` and
`Read` now wrap their `docker exec` in a confinement preamble
(`buildConfinedContainerCommand` in `built-in-tools/tool-transforms.js`) that resolves
the path physically *inside* the container and refuses unless it lands under the
resolved `/workspace`; the body then operates on the resolved path, not the alias. The
host-side lexical checks are kept in front of it — they need nothing from the guest's
userland — and the host refuses any container reply that does not carry the preamble's
sentinel, so a command that lost the guard is an error rather than a quiet "no matches".

## 1a. The configured Claude config directory is treated like `.claude`

`CLAUDE_CONFIG_DIR` moves claude's config directory. The floor and the session-cwd
check resolve it with `utils/claude-config-dir.js` (`claudeConfigDir()`, the same
canonical, symlink-resolved path the rest of the server uses) and apply the
`.claude` rules to it, whatever it is named.

- **Dedicated directory** (named other than `.claude`, and not `$HOME` or an
  ancestor of it): the full (write) floor covers every path inside it; both floors
  cover `settings*.json` directly inside it. This holds inside a Claude Code
  worktree of the session workspace too: the worktree carve-out does not switch it
  off.
- **Recognised by filesystem object as well as spelling:** a case or Unicode
  normalisation variant of a path component, or a second path to the directory,
  is the same directory. A directory that does not exist yet is recognised through
  its deepest existing ancestor (by filesystem object) plus the missing names. A
  location that cannot be checked, or a request whose lookups exceed the call's
  identity budget (separate from the component walk), floors; lookups are cached within
  one evaluation. Missing names are compared the way the filesystem would (case,
  Unicode normalisation, trailing dots and spaces).
- **Grep:** a recursive search from the directory, or from a directory above it,
  floors unless a `glob` narrows it (an exclusion-only glob does not narrow). A
  `glob` is also tested against bare `settings*.json` when the search is near it.
- **`.credentials.json`** is a secret file name under both floors, at any depth,
  for the default location and any override alike.
- **Named `.claude`, anywhere:** the existing name rules already cover it; nothing
  extra applies.
- **Override equal to `$HOME` or an ancestor of it** (the resolver accepts these;
  an override inside `$HOME` is dedicated, not this case): not floored wholesale,
  and not refused as a cwd, which would prompt for or lock out the whole home
  directory. Only `settings*.json` directly inside it (and the credentials name)
  floor, and only a Grep from that directory or above counts as reaching them.
- **Override the resolver rejects** (relative, `~/x`, `/`, an alias of `/`): ignored
  with a startup warning, so claude and the floor both use `~/.claude`.
- **Session cwd:** a cwd inside the directory is refused at the one creation
  boundary in `SessionManager` (an omitted cwd, the startup default, a restored
  session and a checkpoint branch included), matched by filesystem object. A
  worktree directory is judged before it is created or recreated. A
  restored session that now points into it fails the restore like any other
  (logged, parked), and the WS handlers refuse it through `validateCwdAllowed`.
- **Containers:** a claude spawn in a Docker session (SDK and CLI) runs through
  `env -u CLAUDE_CONFIG_DIR` (plus `-u` for each parent Claude Code session marker,
  `CLAUDE_PARENT_SESSION_ENV`, so a marker the image, pod or compose service defines
  does not make claude believe it is a nested session), and a Kubernetes or Rancher
  Pod spawn asks the sidecar to remove the same names (`unsetEnv`). Claude then uses
  its own `<HOME>/.claude`, which the floor recognises by name, whatever the image
  defines; its credentials and global config stay where they are. A non-claude exec
  is left alone.
- **Windows:** containment is case-insensitive and drive-aware
  (`pathPiecesUnder`), and an 8.3 short-name segment floors as elsewhere. The
  Windows spelling is tested through the verdict function on every host; the full
  predicate runs natively only on a Windows runner.
- The directory is read from the daemon's environment, per call. Both pipelines
  reach it through `isFlooredTarget`.
- **Limits.** A read through a hard link to a settings file under another name is
  not identity-checked. A bind mount of only a descendant of the directory is not
  recognised. The floor is path-based, so the time between check and use remains
  (see the TOCTOU note above).

### 1b. Claude Code session keys and inbox sockets

Two path families are floored for reads (and writes) on top of the name rules:

- **Session key files.** `<claude config dir>/sessions/*.key`. The `.key` extension
  rule already floors every such file, in the default `~/.claude` and under any
  `CLAUDE_CONFIG_DIR` override. What the name rule could not see is a *search*, so
  the following floor too:
  - a `Grep` or `Glob` whose `path` is exactly `<claude config dir>/sessions`;
  - a `Grep` rooted at the config directory, or at any ancestor of it (`$HOME`,
    `/`), unless its `glob` provably cannot select a `.key` file. Claude Code's
    Grep passes `--hidden`, so a route through a dot-named directory counts: a
    `Grep` from `$HOME` reaches `~/.claude/sessions/*.key` and floors. A search from
    a directory that does not contain the config dir is unaffected. This is a
    separate rule from the non-`.claude`-named config-root rule in §1a
    (`_searchReachToConfigRoot`), which guards `settings*.json`, skips a
    `.claude`-named root, and is switched off by any include glob. The `sessions`
    rule applies to the default `~/.claude` as well. **The glob rule:** the rule is
    switched off only when the glob has an include and every include (under both
    readings of the field) stays inside the analysable grammar and ends in a fixed
    extension other than `key`, such as `*.js` or `src/**/*.{js,ts}`. Everything
    else keeps the floor: `*`, `**`, `sessions/123*`, `sessions/**`, `**/*.key`,
    `*.{js,key}`, `*.k*`, a class or escape, a directory, and a glob that only
    excludes. The glob's own secret analysis (§ Grep `glob`) still applies on top;
  - a `Grep` or `Glob` with **no path field**, which searches from the session
    cwd: the cwd stands in for the missing root, for all the rules here. A pathless
    search from an ordinary cwd is unchanged;
  - `Glob` returns names only, so it floors only when rooted *in* `sessions` (or the
    socket directory), never from the config directory or above.
- **Directories that hold read-floored files.** A `Grep` rooted at one of the
  directories that contain the credential-dense files of §1 (`.git`, `.claude`,
  `.config/git`, derived from the same tables the read floor matches) recursively
  reads those files, so it floors, in the written and the symlink-resolved spelling
  of the root and in any case or `./`, trailing-`/` or `..` form. It does not floor
  when an include `glob` narrows the search away from every protected file; a glob
  that can select one (`config`, `*.json` under `.claude`, `*`), or that only
  excludes, keeps the floor. A pathless `Grep` whose cwd is one of these
  directories is rooted there. `Glob` returns names only, so it stays unfloored
  there. A search rooted *above* such a directory (the project root, `$HOME`) is
  not judged by this rule and remains under the directory-search note in §
  "A directory Grep reads what the ignore rules let through". The roots not judged
  include the project root, `.config`, `.claude/worktrees/<name>` and `$HOME`.
  A bare `Grep` rooted at one of the directories (no `glob`, only an exclusion
  glob, or only a `type`) prompts, so pass an include glob or search a
  subdirectory instead.
- **Inbox sockets.** Any path at or below `/tmp/cc-socks` or `/private/tmp/cc-socks`,
  matched on the resolved absolute path (written and symlink-resolved), so a relative
  path, a `..` route, a symlink into it, and either spelling of `/tmp` on macOS all
  floor. `/tmp/cc-socks-other`, `/var/tmp/cc-socks` and the same name elsewhere do not.

The protected directories are themselves resolved: `<config>/sessions` and the two
socket paths each match in their written spelling and their symlink-resolved one, so
a directory that is a link, or reached through one, is recognised from either side.
A directory that does not exist yet, or sits below a path component that is not a
directory, resolves through its deepest existing ancestor and names only itself.
The sessions directory and the inbox directories are resolved independently. One
that cannot be resolved at all (for example `EACCES` on a parent) floors every
target at or under its *written* path and every search reaching it, and nothing
else: ordinary reads and searches are unaffected, and the other directory is
unaffected. A config directory that cannot be determined at all names no sessions
directory here; §1a's rule decides that case. Matching is case-insensitive.

The rules live in `_scanResolvedTarget` (`_hitsInboxSocketDir`, `_isSessionsDir`)
and `_searchRootFloored`, reached through `isFlooredTarget`, so both pipelines share
them. `hooks/permission-hook.sh` probes every `Grep` and `Glob` call, because either
may carry no path field. Tests: `permission-floor-session-keys-inbox.test.js` and the
hook cases in `permission-hook-floor.test.js`.

**Not covered.** A `Glob` `pattern` is not a path field, so a pattern that names the
directory (`<claude config dir>/sessions/*.key` with no `path`) is not inspected.
`Bash` reaches both families, as it does `.env` (see Known limits).

**The editor's generic writes use the same floor (#8337).** `write_file` and the
`#` quick-append resolve their target the way the write will open it, then ask
`isFlooredTarget('Write', ...)`. A floored target answers
`PROTECTED_PATH_CONFIRM_REQUIRED` (on `write_file_result` / `append_memory_result`) and
writes nothing, unless the request carries `confirmProtected: true`, which the client
sends only after the user confirms. The chroxy config-directory refusal (#8331) runs
first and is never lifted by the flag.
The floor is consulted on both the requested path (links not followed) and the resolved
path, so a protected name that links to an ordinary file still prompts. This client-write
check shares the check-to-open race in §5 Known limits.

## 2. Precedence — the floor beats every lenient mode

The floor is checked **before** any short-circuit, on **both** pipelines:

| Lenient path | Without the floor | With the floor |
|---|---|---|
| `auto` (SDK `bypassPermissions` + `PreToolUse`) | allow everything | protected/secret target → prompt |
| `acceptEdits` | auto-approve file ops | protected/secret target → prompt; any target outside the session directory → prompt (below) |
| a broad `allow` rule (session or persisted project rule) | auto-approve the tool | protected/secret target → prompt |
| a `deny` rule | deny | deny (unchanged — the floor never widens access) |

A target that starts with `~` is judged both as written and as the home path the
tools expand it to (`~/x` is `$HOME/x`, `~name/x` a sibling of `$HOME`).

The floor runs **before** session and persisted `allow` rules in every mode, so a
broad `Read` or `Write` allow rule never answers for a floored target, Chroxy's
per-session control files and config directory included.

Because a `Grep` rooted above the Chroxy config directory or a temp base floors,
a session whose working directory is `$HOME` (or above it) prompts for every
`Grep` that does not name a narrower `path`, and so does a session whose working
directory is the system temp directory (or above it). A project-rooted search
reaches neither and is unaffected.

A claude-tui attachment lives outside the session's working directory, under
the session's temp directory. In `auto` it is readable without a prompt; in
`acceptEdits` it is subject to the ordinary outside rule below, so reading it
prompts.

**acceptEdits stays inside the session directory.** `acceptEdits` approves a file
tool (`Read`, `Write`, `Edit`, `NotebookEdit`, `Glob`, `Grep`, and `apply_patch`
in process) without a prompt only when every target resolves inside the session's
working directory: each path field, each `changes[]` path and rename destination,
and for a search its root (its `path`, or the cwd). A target is inside when it is
under the cwd both as written (`..` and absolute paths resolved against the cwd)
and as the filesystem resolves it, symlinks followed component by component. A
`Glob` `pattern` or `Grep` `glob` is judged per brace alternative and per path
segment: a `..` segment, a leading `~`, or a fixed leading part (the segments
before the first wildcard, from the filesystem root for an absolute alternative
and from the search root for a relative one) that does not resolve inside the cwd,
symlinks followed, counts as outside (a name such as `release..notes.txt` is
ordinary, and an absolute pattern inside the cwd is inside). A relative prefix is
resolved from the directory the search root names on disk, so a root such as
`link/..` is followed through the link before its `..`. A target that starts with
`~` or holds `$NAME`, `${NAME}` or `%NAME%` variable syntax, a path field that is
not a string, a call with no target, an incomplete change list or a resolution
error prompts.

An explicit `allow` rule (session or persisted) is the user's own grant: for an
ordinary target outside the session directory it still answers before
`acceptEdits` is consulted, so the session-directory rule adds a prompt only
where no rule already decides. The floor, above, is the one thing an `allow`
rule cannot answer for. The predicate is `isInsideSessionScope`
(permission-floor.js); `permission-manager.js` asks it in process, and the hook's
acceptEdits branch probes `POST /permission-floor` with the
`X-Chroxy-Floor-Scope: session` header, which makes the daemon also answer
`floor: true` for a target outside the cwd. `auto` is unchanged. Tests:
`accept-edits-session-directory.test.js`, `permission-floor-chroxy-control.test.js`.

Known limits of the session-directory rule and of the per-session control-file
floor:

- Actions the Codex sandbox authorises by itself never reach this check; only the
  requests Codex sends for approval do.
- A docker (BYOK) session names files under `/workspace`, while the check uses
  the host cwd, so absolute container paths are outside and prompt.
- Extra workspace roots (`--add-dir`) are not part of the session directory and
  prompt.
- Hard links and a change between the check and the open are not seen by a
  path check.
- The hook still reads the permission mode from the session's local mode file
  (then its environment); the file itself is under the floor.

## 3. Both pipelines, ONE implementation

Chroxy has two permission pipelines, and the floor must be identical on both.

```
IN-PROCESS (SDK / BYOK / supported provider adapters)
  canUseTool ───────────────────────────────────────────┐
  SDK Auto PreToolUse ──→ PermissionManager             │
                         └─ isFlooredTarget(...) ───────┤
                                                        │
HOOK-ROUTED (claude-tui and cli-session)
  Claude Code PreToolUse → hooks/permission-hook.sh      │  permission-floor.js
     ├─ approve / plan  → POST /permission (prompt)      │  (single source of truth)
     └─ auto / acceptEdits                               │
          └─ POST /permission-floor ────────────────────┘
               ├─ floor:false → short-circuit (allow), as before
               └─ anything else → POST /permission (prompt)
```

- **`packages/server/src/permission-floor.js`** is the single source of truth: the
  segment matchers, the two-pass resolution, and `isFlooredTarget(tool, input, cwd)`
  — the tool-aware choice between the read floor and the full floor. It is a **leaf
  module** (no logger, no EventEmitter, no rule store) precisely so an HTTP handler
  can import it without pulling in `PermissionManager`.
- **The shell hook holds none of the floor.** It decides `auto`/`acceptEdits` itself
  and therefore never reaches `permission-manager.js` — that gap *was* #7004: on the
  default provider, `auto`/`acceptEdits` read `.env` / `id_rsa` and wrote into
  `.git`/`.claude` with no prompt. The hook now asks the daemon instead of
  re-deriving path rules in bash (a shell copy would be a second source of truth and
  would drift — the #6986/#7001 lesson).
- **Exactly one copy of the hook decides inside a claude-tui child** (#8263). A TUI
  child loads the user-level `~/.claude/settings.json` as well as its per-session
  `--settings` file, so a chroxy entry stranded in the user-level file (an orphan of
  a crashed claude-cli session) used to run `permission-hook.sh` twice per tool call.
  The per-session command now carries `--session-settings`, `_buildPtyEnv` sets
  `CHROXY_TUI_CHILD=1`, and the script exits silently ("no decision") only when it
  runs in a TUI child **without** the marker. The marked copy runs the whole script,
  floor probe included, so the floor is enforced exactly once per call, by the copy
  the session registered. Outside a TUI child (claude-cli's user-level registration,
  plain Claude Code) nothing changes, and a missing flag degrades to the old
  double-run, never to a skipped floor. The daemon does **not** sweep or clean the
  user-level file: an entry there may belong to a live claude-cli session of another
  daemon, and the register/unregister path has its own pre-existing hazards (#8350). A
  claude-cli session's `start()` still registers its own hook there, as before. `chroxy
  doctor` warns about a stranded entry (read-only; it also warns when the file cannot
  be read) and tells the operator to remove it by hand. One consequence: tool
  subprocesses of a claude-tui session inherit `CHROXY_TUI_CHILD` and `CHROXY_PORT`,
  so a nested `claude` started from a claude-tui shell has its unmarked user-level
  chroxy hook inert; that nested session's own permission handling applies.
- **The per-session hook command shell-quotes the script path** (#8263). Claude runs a
  hook's `command` through a shell and treats a hook that cannot start (exit 127) as
  non-blocking, so an install path containing a space used to skip the floor probe and
  the `/permission` request for the marked copy — the only copy left deciding. The path
  is quoted as one POSIX word (`shellQuotePath`), the marker stays a separate word, and
  a plain path is written exactly as before. The claude-cli registration is quoted the
  same way, and `_isChroxyHookEntry` still recognises both the old unquoted and the
  quoted form.
- **Both hook registrations set `onFailure: "block"`.** A permission hook that Claude
  Code cancels at its timeout, or that cannot be run, has given no decision; with this
  key that outcome blocks the tool call. The user-level command first checks that the
  session is one of Chroxy's claude-cli sessions (`CHROXY_PORT` set, `CHROXY_TUI_CHILD`
  not `1`, both read so that an inherited `nounset` cannot make the check itself fail)
  and otherwise exits 0 with no output, without running the script, so an
  entry left behind does nothing in an ordinary Claude Code session or in a claude-tui
  child even when the script it names has gone. Claude Code builds that predate the
  option ignore the key; on those a hook that fails is still non-blocking. The Agent
  SDK's PreToolUse callback on an Auto turn answers a permission check that throws
  with a deny.
- **The hook-routed pipeline's own files are floored by the filesystem, and the base
  dir is checked rather than assumed** (#7337 for `claude-cli`, #7372 for
  `claude-tui`). Both providers keep their per-session state — `settings.json` that
  registers the hook, the hook payloads, and the re-readable `permission-mode`
  sidecar the hook consults on every tool call — in a dir under `os.tmpdir()`.
  `mkdirSync(base, { recursive: true })` returns silently when the base already
  exists, *including when it is a symlink to a directory*, and then creates children
  through it at the umask default. On Linux `os.tmpdir()` is the shared `/tmp`, so
  another local user could pre-create `/tmp/chroxy-claude-tui`, read the
  world-readable base to learn the session uuid, and substitute a session dir whose
  `permission-mode` reads `auto`. `ensureOwnedBaseDir()` in
  `packages/server/src/utils/stale-session-dirs.js` is the one implementation of the
  check — it creates the base at `0700`, refuses a symlinked or foreign-uid base, and
  re-asserts the mode on an adopted one. macOS is unaffected (per-user `$TMPDIR` at
  `0700`), which is precisely why this is an explicit check and not a platform
  assumption. The two providers differ on the *response*, deliberately: `claude-cli`
  degrades to env-var-only (losing mid-session mode switching), while **`claude-tui`
  fails session start** with `SINK_BASE_UNTRUSTED` — its sink carries the whole hook
  pipeline, so running on without it would be a session that reports success while
  the floor is silently unenforced.
- **The base check above only ran at create time and at vanish-recreate time — not
  on every read — until #7875.** `ensureOwnedBaseDir()` ran in exactly two places
  for `claude-tui`: `start()`, and `_recoverSinkDir()`'s recreate branch, which is
  reached only when the poll loop's `readdir` has *failed*. A squat that instead
  left a **readable** directory at the sink path (base swapped for a symlink whose
  target has a same-named session dir already inside it, or the base's own
  permissions widened after start) made `readdir` **succeed**, so neither check was
  ever reached — the attacker's `pre-`/`post-`/`stop-*.json` files were parsed as
  genuine hook events, and `claude`'s own hook writes passed through the squatted
  base too, so the attacker could read every tool input/output for the rest of the
  session and control the `permission-mode` sidecar the hook re-reads on every tool
  call (the hard floor in `permission-floor.js` still held; everything layered above
  it did not). `start()` now binds an fd to the validated base and records its
  `dev`+`ino`; every `drainHookFiles` poll pass (~every 150ms during an active
  turn) and `_recoverSinkDir`'s stat-able-but-unreadable branch re-`lstat` the base
  and compare symlink/directory/uid/mode **and** that identity — a path-only
  re-check cannot tell the original base from a same-looking replacement (same
  mode, same owner, same path, different inode), which is why the fd-bound identity
  is the primary check, not the mode/uid checks alone. A failed re-check ends the
  current turn with `SINK_BASE_UNTRUSTED` (Ctrl-C into the PTY, no attacker payload
  ever read); the session is left running for a retry rather than torn down
  outright, matching how the other mid-turn backstops (`_handleHardTimeout`,
  `_handleStreamStall`) already behave — a base still compromised on the next turn
  is caught again on that turn's very first poll.
- **Two narrower gaps in the #7875 fix, closed in review (#7926).** (1) Read-side
  TOCTOU: the base is checked once at the top of a `drainHookFiles` pass, but
  `readdir`/`readFile` are real async fs calls that yield the event loop — a base
  swap landing after a file was already read, but before the pass finished, was
  never re-checked. `drainHookFiles` now collects a pass's reads into a pending
  batch without emitting or unlinking anything, re-validates the base exactly once
  more, and discards the ENTIRE batch (not just files read after the swap) on a
  mismatch. (2) The base check says nothing about an individual file inside a base
  that DID validate: `_hookReadFile` previously followed a symlink unconditionally.
  It now opens each hook file with `O_NOFOLLOW` and requires a regular file, so a
  symlink planted at a hook-file name is skipped (logged) rather than parsed as a
  genuine payload. That `open()` also sets `O_NONBLOCK` (re-review fix, same #7926):
  without it, a FIFO planted at a hook-file name would block the `open()` call
  itself until a writer connects — confirmed to leave the underlying libuv-threadpool
  op permanently unsettled, one occupied thread per distinct planted FIFO name,
  shared process-wide across every session's `fs` calls. `O_NONBLOCK` makes `open()`
  return immediately regardless of a writer, so the `isFile()` check can still refuse
  it; POSIX defines `O_NONBLOCK` as a no-op for a regular file, so legitimate reads
  are unaffected.
- **SDK Auto uses the SDK's native `PreToolUse` callback.** `bypassPermissions`
  suppresses `canUseTool`, but the callback still runs before every tool. It sends
  the tool name and input through the same `PermissionManager`: benign operations
  return immediately without a prompt, while a protected target waits for the real
  user decision. The callback contains no path predicate of its own.
- **Codex app-server Auto keeps `approvalPolicy: 'on-request'` (#8619).** That
  protocol exposes Chroxy's approval callbacks only through approval requests,
  which `never` does not emit — so Auto is never mapped to `never`. Every mode
  uses `on-request`; under Auto the `PermissionManager`'s auto-mode path answers
  each `requestApproval` without a prompt unless `isFlooredTarget` reserves it
  for a human (a protected-path or secret-read `apply_patch` still prompts), which
  is exactly the floor coverage Approve and Accept Edits have. The
  `allowAutoPermissionMode` config gate and the bound-client refusal apply to a
  codex switch exactly as they do to Claude (`settings-handlers.js`), and the
  daemon advertises the gate as `auth_ok.capabilities.autoPermissionMode` so a
  client can disable Auto with the real reason. (`#7825` introduced the
  rejection of codex Auto at create/restore/switch; #8619 removed it.) What no
  mode covers: an action the native sandbox already authorizes runs without any
  RPC, in Auto as in Approve, so `permissionFloor` stays `false` and the
  enforcement reported for every codex mode is `unknown`, not `chroxy`. Codex
  `read-only`, `workspace-write`, and `danger-full-access` are native sandbox
  settings reported separately; they do not prove that Chroxy's prompt floor
  ran. A codex sandbox-scope escalation (`request_permissions`) always prompts,
  fresh or pending: the auto short-circuit skips every `NOT_DELEGABLE_TOOLS`
  member for the same reason `autoAllowPending` leaves one pending (#7975) — it
  carries no path for the floor to see, yet a turn-scoped grant would switch
  the `apply_patch` floor off for the rest of the turn.

Permission-mode metadata reports both `supported` and `enforcement`. Current
adapters use `chroxy`, `unsupported`, or `unknown`; Codex sandbox copy identifies
native sandbox enforcement separately. Missing provider declarations are reported
as `unknown` and remain usable for backward-compatible third-party providers.

### `POST /permission-floor`

| | |
|---|---|
| Auth | the **per-session hook secret**, same class and same validator as `POST /permission` (see [`bearer-token-authority.md` §5](bearer-token-authority.md#5-per-session-hook-secrets)) |
| Request | the PreToolUse payload the hook already holds (`tool_name`, `tool_input`, `cwd`), capped at 1 MiB (`MAX_FLOOR_BODY` in `ws-permissions.js`) — deliberately much larger than `/permission`'s 64 KB, see §5 |
| Response | `200` is exactly `{ "floor": true \| false }` — the top-level `floor` key is the only thing the hook reads, and the only status that can ever carry `false`. The error statuses are fail-closed by construction: `400` (unparseable body / request-stream error) and `413` (oversize) → `{ floor: true }`, `429` → `{ error, floor: true, retryAfterMs }`, `500` → `{ error, floor: true }`, and `403` (bad hook secret) → `{ error: 'unauthorized' }` with **no** `floor` key at all, which the hook treats the same way it treats every non-`false` answer: prompt. No requestId, no pending request, no broadcast, no push on any of them |
| cwd basis | the **owning session's `cwd`** (resolved from the presented hook secret) and nothing else — identical to what `PermissionManager` is constructed with. There is no `process.cwd()` fallback and (#7020) no fallback to the payload's own `cwd`: a caller-chosen resolution base can UNDER-floor (naming `/repo/.git` as the base makes the relative scan of `/repo/.git/config` see only `config`). An unresolvable session answers `floor: true` |
| Rate limit | its own limiter with a much larger budget than `/permission` (600/min, burst 200): this fires once per **tool call**, not once per human decision |

**The hook treats only an explicit `"floor":false` as clearance.** Floored, `4xx`,
`429`, `5xx`, an unparseable body, an unreachable daemon — every other outcome routes
the call to a real prompt. So each failure mode degrades to *"the user is asked"*,
never to *"silently allowed"*. If the prompt itself cannot be delivered, the
pre-existing #5330 fail-closed deny applies.

The server side fails closed too: a non-object payload, a missing `tool_name`, a
missing/non-object `tool_input`, or an unresolvable cwd all answer `floor: true`. This
is deliberately stricter than the in-process path, which receives already-typed
inputs from the SDK rather than parsing an untrusted HTTP body.

### The verdict on the wire — `permission_request.floored` (#7968)

Every `permission_request` the daemon sends carries `floored: boolean`, so a client can
tell a prompt the floor forced from an ordinary one. It is computed by the same single
implementation, never a copy: the in-process pipeline sends the `protectedTarget` its
short-circuits already used; the hook-routed `POST /permission` calls
`evaluateHookFloorRequest` — the helper `POST /permission-floor` answers with — anchored
on the owning session's cwd (an unresolvable session sends `true`). Both reconnect
resends replay the verdict stashed at creation rather than re-deriving it.

Every hop fails closed: the event normalizer and both resends send anything but an
explicit `false` as `true`, and `buildPermissionRequestMessage` builds a missing verdict
as `true` (its callers are plain JS, so its TS signature cannot require one).
The schema keeps the field **optional** only so a client can parse an older daemon's
message; a consumer must read an absent `floored` as *unknown*, never as `false`.

**`floored: false` is the path floor's verdict, not a safety verdict.** It says the
floor did not force this prompt — nothing more. Prompts the floor never inspects are
always `false`: command-shaped tools (`Bash`, codex `shell` — which can `cat .env`),
`WebFetch`, an MCP spawn-trust prompt (`mcp_spawn`, a persistent trust grant), and a
codex sandbox scope escalation (`request_permissions`). Anything that
answers prompts without a person (e.g. the agent-control MCP) needs its own policy for
those; `floored` only guarantees it never approves one the floor reserved for a human.

## 4. Editing the floor — the anti-drift rules

1. **Change `permission-floor.js` and nothing else.** Both call sites import
   `isFlooredTarget` from it. Never inline a floor check at a call site, and never
   re-derive "which tool gets which floor" (`SECRET_READ_FLOOR_TOOLS`) outside that
   module — `tests/permission-hook-floor.test.js` fails if either happens.
2. **Adding a path-naming field** to `PROTECTED_PATH_INPUT_FIELDS` also requires
   updating the hook's negative pre-filter (the `case "$REQUEST" in *'"field"'*`
   line in `hooks/permission-hook.sh`). That pre-filter exists only so a payload
   naming **no** path field skips the round trip — such an input provably cannot be
   floored, so a path-less tool keeps its exact pre-#7004 behaviour. It is a
   *narrowing* filter, and the same test asserts it covers every field the floor
   scans, so drift fails CI rather than silently under-flooring. #7020 narrowed the
   two premises that argument rests on, both resolving toward the probe. Each guard
   proves exactly this much, and no more:
   - **Last-byte shape check.** A payload whose last non-whitespace byte is not `}`
     is definitely not a JSON object, so it proves nothing about path fields and
     leaves the auto-allow path directly (no probe, so the guard holds even when the
     daemon is unreachable). That catches an empty body and a prefix truncation. It
     is **not** a completeness check: a truncation that happens to land on a `}`
     (`…,"permission_suggestions":{}`) still looks complete and still skips the
     probe — the residual is tracked in **#7043**. Trailing whitespace is trimmed
     before the check because `REQUEST=$(cat -)` strips trailing *newlines* only,
     and a `}\r\n`-terminated payload would otherwise route every `auto` /
     `acceptEdits` call to a phone prompt.
   - **`\u` escape → probe.** `\uXXXX` is the only *valid* JSON escape that can
     spell one of these keys, which a byte-level scan would miss and the server's
     semantic lookup would not — so this closes the **valid-escape key-spelling**
     gap. An *invalid* escape (`\U`, `\x`) is not covered: it matches neither the
     key literals nor this arm, so the pre-filter still skips and the daemon is
     never asked. Such a body parses nowhere, so it is not model- or
     remote-reachable, but the byte-scan-vs-semantic-lookup divergence does survive
     there — also #7043.
3. **Keep the parity matrix honest.** `tests/permission-hook-floor.test.js` runs a
   `(tool, target)` matrix through both pipelines and asserts they agree. Its
   `WORKTREE_MATRIX` (#8741) does the same under a real on-disk cwd, because
   whether a directory is a worktree root is decided on the filesystem.

## 4a. An approved edit never changes where a write lands, or what it is made of (#8446)

The pre-write review (`features.ide`) lets the operator drop hunks of a `Write`/`Edit`
before approving it. The floor decides *whether* the prompt appears; this decides what
an approve with edits can do, and it lives in `edited-input.js` and
`mergeEditedInput` (`permission-manager.js`).

- **Only the content field changes.** `EDITABLE_INPUT_FIELDS` (`Write` content, `Edit`
  `new_string`, `Bash` command) is the whole whitelist; `file_path` and `old_string`
  always come from the original input, so an edit cannot move a write off a floored
  path. A guard test fails if a path field is ever added.
- **The client sends decisions, never content.** The review is drawn over the REDACTED
  tool input (`get_permission_input`), so text built from it carries `[REDACTED]` where
  a secret was. The client sends `editedInput.droppedHunks` and `keptHunks`, the `@@`
  ranges of every hunk it was shown, and the server rebuilds the written text from the
  RAW input it holds: the proposed text with each dropped hunk's lines replaced by the
  original's. The server computes the diff itself over the same redacted copy, with the
  same differ the clients use (`computeHunks`, one implementation in `@chroxy/protocol`),
  and requires `droppedHunks` plus `keptHunks` to be exactly that list of hunks: the same
  headers, each once, none missing, none extra. That is what stops a range landing off
  its hunk, a zero-count side inventing an insertion or a deletion, or a partition that
  covers the right lines in the wrong pieces and deletes a line both sides share. A
  `droppedHunks` key, an empty list included, puts the field in hunk mode, and any text
  the client also sends for that field is ignored.
- **A change redaction hid can only be approved or denied whole.** If the raw original
  and proposal differ at a line the shown copy reads as unchanged (a rotated key, in a gap
  or in a hunk's context) and the client dropped any hunk, the edit is refused: writing it
  would apply a change the operator never saw. With no hunk dropped a plain approve is
  unchanged.
- **Text from a client is a base only where redaction changed nothing.** An older
  client's narrowed text, or an edited Bash command, is refused outright when redaction
  changed the copy it was drawn from (the field, and for an Edit the text it replaces),
  whatever the text contains: counting placeholders cannot say where one came from.
  Where redaction changed nothing, a literal `[REDACTED]` in the text is just text.
- **Refusal is a deny.** Ranges that are malformed, out of range, overlapping, not a real
  diff, or that cannot be mapped back because redaction changed the line count are
  refused, as is any unexpected failure while applying an edit. The request is DENIED
  (nothing runs, the agent's tool result says why), in the manager that holds it (a BYOK
  subagent's prompt lives in its child), and the answering client gets a
  `PERMISSION_EDIT_REFUSED` error. It is not left pending: a client marks a prompt
  answered the moment it sends.
- **Only the in-process pipeline applies edits.** Hook-routed prompts (claude-tui,
  claude-cli) have no `PermissionManager`; their resolver path passes only the
  decision, and they have no pending input to pull, so no review is offered.

## 5. Known limits

- **TOCTOU (#6922).** Resolution happens at permission-check time and is not atomic
  with the downstream `open`. A symlink can be swapped between the check and the
  read/write (e.g. via an un-floored `Bash` step), so a benign realpath here does not
  *guarantee* a benign open later. Chroxy does not own the downstream `open` for the
  SDK/TUI/codex providers, so an atomic guard is not achievable at this layer. The
  floor is defence-in-depth and prompt-only. The #8741 worktree check (an `lstat`
  walk down from `.claude`) has the same limit.
- **A path-scoped rule is a decision-time filter too.** A rule's `path` scope is checked
  against the target's real location when the call is decided, with the same walk and
  the same limit as the floor: it does not bind the filesystem objects the later open
  uses. A scoped `deny` rule matches a call when any of its targets is inside the scope,
  or when the targets cannot be determined. It does not match a Grep or Glob whose
  search root lies above the scope.
- **A floored target whose payload exceeds 64 KB is denied, not prompted.** The probe
  accepts up to 1 MiB, but `POST /permission` caps bodies at 64 KB (it *holds* the
  payload for five minutes and broadcasts it to clients), so a `Write` of a >64 KB
  file into a protected path answers the pre-existing 413 deny instead of raising a
  prompt. Ordinary (non-floored) large writes are unaffected — they never leave the
  fast path. This is the pre-#7004 oversize rule, unchanged; a fix belongs with that
  cap, not with the floor.
- **The hook pre-filter's completeness guard is a heuristic (#7043).** It rejects a
  payload whose last non-whitespace byte is not `}`, which catches an empty body and
  a prefix truncation but not a truncation landing on a brace; and it probes on `\u`,
  which covers every *valid* JSON escape that can spell a path key but not an invalid
  one (`\U`, `\x`) — for those the daemon is never asked. Both residuals need a
  producer that emits a truncated or non-JSON payload, so neither is model- or
  remote-reachable; #7043 carries the candidate fixes (probe on any backslash, or a
  real structural check).
- **A directory Grep reads what the ignore rules let through.** With no `glob`, a
  `Grep` of a benign `path` reads every non-ignored file under it, a committed secret
  included. The floor sees the path, not the directory's contents, which is why `Grep`
  stays off the external-planner allowlist (`FLOOR_ALLOWLISTED_TOOLS`) even after
  #7978. With no ripgrep (every `node:22-slim` container; any host without `rg`),
  BYOK's fallback no longer walks the directory with `grep -r` (#7981): it builds the
  COMPLETE file list first and only then greps it. Inside a git work tree (git
  present, root not itself gitignored) the list is `git ls-files --cached --others
  --exclude-standard` minus tracked files that are also ignored (ripgrep skips
  those), which honours `.gitignore`, `.git/info/exclude` and the global excludes; a
  nested repository is expanded with the find lister. Otherwise it is `find`,
  pruning hidden entries and unreadable directories (skipped with a one-line stderr
  note). Either way a path with a component starting with `.` is dropped (ripgrep's
  hidden rule), judged on the path **relative to the search root**, so a root that is
  itself hidden or under a hidden directory (`/home/u/.config/proj`) is still
  searched, as is a root inside a gitignored directory (`build/`,
  `node_modules/pkg`). A candidate with a symlinked ancestor under the root is
  dropped, so a tracked `sub/f.txt` whose `sub` was swapped for a link cannot read
  outside. An explicitly named file root is searched as named, hidden or not, as
  ripgrep does. A listing that cannot run (no `find`, either lister failing midway)
  prints nothing and exits 2 with the reason on stderr, never "no matches" and never
  a partial result. **Remaining limits:** outside a git work tree, or where git is
  not installed (stock `node:22-slim`, so the container path), a gitignored
  *non-hidden* file (`secrets.json` listed in a `.gitignore`) cannot be known and is
  still read, so there the barrier matches ripgrep's for hidden files only; files
  inside an expanded nested repository are filtered by the hidden rule only (the
  nested repo's own ignore rules are not applied); and an unreadable directory is
  skipped rather than searched, as ripgrep does with a warning.
- **Command-shaped access is out of scope.** `Bash` can read `.env` — the floor
  guards *path fields*, and `Bash` is in `NEVER_AUTO_ALLOW` (never rule-whitelisted)
  but IS auto-approved under `auto`. Flipping a session to `auto` remains a
  host-level privilege escalation, gated accordingly
  (`AUTO_MODE_FORBIDDEN_BOUND_CLIENT`, and `allowAutoPermissionMode` in local config).
