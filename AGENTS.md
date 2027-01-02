# Chroxy Development Notes

This is the authored project contract for every coding host. Edit `AGENTS.md`
directly; `CLAUDE.md` and `GEMINI.md` import it. References to Claude, the
`claude` CLI, or `.claude/` describe that tooling; apply the equivalent for your host.

<!-- chroxy-required-rule:start project-overview -->
## Project Overview

**Chroxy** is a remote terminal app for Claude Code. Run a lightweight daemon on your dev machine, connect from your phone via a secure tunnel. Get both a full terminal view and a clean chat-like UI that parses Claude Code's output into readable messages.

**Tech Stack:** Node.js (server), React Native/Expo (mobile app), WebSocket over Cloudflare tunnel

Before navigating the monorepo, read [docs/architecture/reference.md](docs/architecture/reference.md) (package layout).

**Current Status (v0.11.19):**
- Server works: CLI headless mode, multi-provider registry (Claude SDK/CLI/TUI, BYOK, Gemini, Codex — **app-server driver is now the default (#6616): approvals surfaced in Chroxy's permission pipeline + permission-mode switching incl. unattended Auto behind `allowAutoPermissionMode` (#8619) + image vision + intra-session memory; `CHROXY_CODEX_APPSERVER=0` falls back to legacy `codex exec`** — DeepSeek, Ollama, config-driven Anthropic-compatible + OpenAI-compatible endpoints), WebSocket protocol, Cloudflare tunnel (Quick + Named), supervisor auto-restart, push notifications + Discord status-embed sink, external-session event ingest (`POST /api/events` + ingest secret), session management, model switching, plan mode detection, background agent tracking, container environments (Docker Compose, DevContainer, snapshots), container/worktree isolation, K8s/Rancher backends (config-driven selection; experimental — live-cluster validation pending #6275), embedded user-shell terminal, daemon identity-key rotation (`chroxy identity rotate`), Control Room env/runtime management, queue-while-processing (mid-turn send + auto-flush), permission rule engine, persistent pairing tokens with a configurable sliding TTL (#6598), encrypted credentials at rest (macOS Keychain / Linux libsecret / Windows DPAPI — #6644), opt-in IDE navigation surface (`features.ide` / `CHROXY_ENABLE_IDE=1` — VSCode-style collapsible file-tree navigator, symbol side-panel, go-to-definition, find-references, find-in-project, Cmd+P quick-open, syntax-highlit viewer; epic #6469 P1+P2 complete), extensible provider/handler system
- Desktop works: Tauri tray app, multi-host LAN client (server picker, mDNS discovery, shared-session join), web dashboard with syntax highlighting, xterm.js terminal, Control Room, notifications, session tabs, voice-to-text (macOS), console page, environment management panel, startup-failure surfacing with retry
- App works: QR code scanning, connection flow with health checks and retries, ConnectionPhase state machine for resilient reconnection, markdown rendering, dual-view chat/terminal, xterm.js terminal emulation (WebView), plan approval UI, agent monitoring, settings screen, voice-to-text input, session rules UI, worktree toggle
- Claude-hooks works: `chroxy-hooks install` registers eight stateless emitters in Claude Code settings so plain (non-chroxy) sessions feed the daemon's notification pipeline — see `docs/guides/discord-notifications.md`
- **Dev build required** — `expo-speech-recognition` native module means Expo Go no longer works. Use `npx expo run:ios` or `npx expo run:android`.

<!-- chroxy-required-rule:end project-overview -->
<!-- chroxy-required-rule:start critical-dev-notes -->
## Critical Dev Notes

### Node.js 22.13+ or 23.4+ Required

The server requires Node.js `^22.13.0 || >=23.4.0` with working built-in `node:sqlite` support. Use an up-to-date Node 22:

```bash
PATH="/opt/homebrew/opt/node@22/bin:$PATH" npx chroxy start
```

Or prefix any npm/node commands with the Node 22 path when running the server.

### Cloudflare Tunnel Dependency

The server uses Cloudflare tunnels for secure remote access. Two modes:
- **Quick Tunnel** (default): random URL, no account needed
- **Named Tunnel** (`--tunnel named`): stable URL, requires Cloudflare account + domain

```bash
brew install cloudflared

# Named tunnel setup (interactive):
npx chroxy tunnel setup
```

### Triage Runbooks

- [`docs/troubleshooting/session-token-mismatch.md`](docs/troubleshooting/session-token-mismatch.md) — how to enable the `[session-binding-*]` debug logs and correlate a `SESSION_TOKEN_MISMATCH` failure by `requestId` (runbook from the resolved #2832 investigation).
- [`docs/troubleshooting/lan-discovery.md`](docs/troubleshooting/lan-discovery.md) — why the mobile app's "Scan Local Network" finds nothing on the same Wi-Fi (it's a **unicast /24 sweep**, not mDNS — router client/AP isolation blocks it) and the router-side fixes + manual/QR fallbacks (#6561).

<!-- chroxy-required-rule:end critical-dev-notes -->
<!-- chroxy-required-rule:start prime-compatibility-and-authority -->
## PRIME Compatibility and Authority

The current user's scope, merge holds and host restrictions survive every skill invocation and resume. A skill cannot widen a review-only/draft-only task. PRIME runs from the owner's per-run charter (outcome, pool, done, check-in; no standing backlog mission), and Chroxy's gated synchronous squash merge, old-debt quota, build invariants and paused cost breaker remain in `.claude/commands/prime-directive.md` and `.claude/skill-profile.md`.

Claude loads the compiled `.claude/skills/prime-directive/SKILL.md` through native `/prime-directive`. Other hosts must verify their own discovery; if unavailable, read that exact local artifact and disclose the manual fallback. Do not infer that this project contract loads machine-global Claude rules or registers slash skills. Preserve the run's owned branch, acceptance, holds, attempts and consumed limits; restored context is not new authority or a fresh budget. PRIME checkpoints continue within scope; NORMAL ends its selected package. Never refresh another active session's instructions as part of a repair.

<!-- chroxy-required-rule:end prime-compatibility-and-authority -->
<!-- chroxy-required-rule:start session-start-protocol -->
## Session Start Protocol

**When user says "Resume" or "Let's start":**
1. `cat AGENTS.md` - Read this file
2. `git status && git log --oneline -5` - Check current state
3. Review open PRs, **separated by author** so external contributions don't get lost in your own queue:
   - Yours: `gh pr list --state open --author @me`
   - **External:** `gh pr list --state open --search "-author:@me"` — flag any results for review attention before starting new marathons (an open external PR may already cover an issue you'd otherwise queue)
4. Check for skill drift: `/skill outdated`. Refresh only the authorized isolated checkout at a deliberate boundary, then compile and verify; do not update active sessions or user-global targets implicitly.

### Skills (pull-based registry)

Before installing, updating or compiling dev-workflow skills, read [docs/dev-workflow-skills.md](docs/dev-workflow-skills.md); runtime session skills are documented in [docs/skills.md](docs/skills.md).

Skills live in the `blamechris/skill-templates` **registry** and install **on demand** via the
`/skill` client — think `npm`/`brew` for `.claude/commands/*.md`. There is no push-deploy and no
`sync.sh`; the old push/`customizations/` workflow is retired.

- **Install-on-miss is a rule:** if `/X` is requested but unavailable, distinguish two
  cases by the **neutral source** `.claude/commands/X.md`: if it's missing, the skill isn't
  installed — run `/skill add X` (fetch + customize + compile). If the source exists but the
  native artifact (`.claude/skills/X/SKILL.md`) is missing, it's just not compiled — run
  `node scripts/compile-skill-targets.mjs --name X` (no registry fetch needed). Then invoke.

After editing a skill's neutral source, recompile with `node scripts/compile-skill-targets.mjs --name <name>`; `node scripts/compile-skill-targets.mjs --check` must pass for repo-local targets. Codex and Pi targets remain per-machine opt-in; CI must never write to `~/.codex` or `~/.pi`.

<!-- chroxy-required-rule:end session-start-protocol -->
<!-- chroxy-required-rule:start git-workflow -->
## Git Workflow

### Zero Attribution Policy

**CRITICAL - READ THIS FIRST:**

Claude must NEVER include ANY of the following in commits, PRs, or any files:
- `Co-Authored-By: Claude` or any Claude co-author line
- `Generated with Claude Code` or similar phrases
- `Generated by Claude` or `Created by Claude`
- Any emoji + "Generated with" pattern
- Any mention of Claude, Anthropic, or AI assistance in commit messages
- Any attribution in PR descriptions

**The user is the SOLE AUTHOR of all work. Period.**

Commit messages should be clean and professional:
```
feat(server): add graceful shutdown on SIGTERM

- Clean up child processes on exit
- Close WebSocket connections
```

NOT:
```
feat: Add feature

🤖 Generated with [Claude Code](...)

Co-Authored-By: Claude...
```

### Branch Naming

```
feat/feature-name         # New features
fix/issue-description     # Bug fixes
refactor/component        # Refactoring
docs/topic                # Documentation
test/test-description     # Test additions
```

### Commit Message Format

```
type(scope): Short summary in present tense

[Optional body with details]
```

**Types:** feat, fix, refactor, docs, test, chore, style, perf
**Scopes:** server, app, desktop, tunnel, ws, cli, ci, docs

### PR Workflow

**CRITICAL: NEVER commit directly to main.** Always use feature branches and PRs.

1. Create feature branch from `main`
2. Develop and test
3. Push and create PR
4. Preserve existing scoped authority and explicit holds; pass the merge gate below before any authorized merge in NORMAL or PRIME
5. Squash merge to main

**Gated Merge Authority:** Delegated implementation includes synchronous squash merge of its selected work in NORMAL and PRIME, except explicit holds, review-only/draft-only requests and actual repository/host restrictions. A session-created PR may be self-merged ONLY after the full review pipeline (`/full-review`: agent review + thread triage) passes with a clean verdict, ALL CI checks are green on the final commit, and ALL review threads are resolved. NEVER use `gh pr merge --auto` or GitHub auto-merge — verify the gates, then merge synchronously and confirm the PR reports `MERGED`. No `--admin`, no protection overrides. Every self-merged PR MUST appear as its own entry in the end-of-session report (PR, issue, review verdict, checks, merge SHA). If a gate fails, diagnose and repair within the remaining allowance or report the specific dependency, keep the PR blocked and advance independent authorized work. Delegate only the actual owner-reserved action.

**Do not request routine authorization again solely because the user is present.** Explicit merge holds remain binding regardless of clean CI/review. Never use GitHub auto-merge; a ready/open PR is not merged delivery.

**Merge Gate — MANDATORY triage when merge is blocked:**

When `gh pr merge` fails with "not mergeable" or "base branch policy prohibits the merge", check in this order:

0. **Re-read the gate at the CURRENT head first.** `mergeStateStatus` is a function of the head SHA — a block recorded before a push is often already gone. Re-run `gh pr view {N} --json mergeable,mergeStateStatus` after every push, and never escalate to the user (or propose an override) off a stale reading. `UNKNOWN` means GitHub is recomputing after a base change, not that a blocker exists — poll it. Treat contradictory readings with equal suspicion: `BLOCKED` + green CI + "0 unresolved threads" means a reading is stale or a requirement is missing from your view (an unreported required check, a ruleset such as a pending Copilot review, required approvals) — re-derive each gate input at the current head instead of assuming, and never override.
1. **Check for merge conflicts:** `gh pr view {N} --json mergeable,mergeStateStatus`. If `CONFLICTING`, rebase or merge main into the branch to resolve, then retry.
2. **Check CI:** `gh pr checks {N}`. If any check is `FAILURE` or `PENDING`, fix the failing check or wait for pending checks, then retry.
3. **Inspect review threads and general summaries at the current head.** Fix, remove or verify containment of blocking findings within authority and remaining limits. Reply and resolve only supported dispositions; keep unremedied blockers open. Recheck actual required approvals/checks rather than assuming threads are the only possible cause. Ask the owner only for a genuinely reserved prerequisite; routine thread cleanup remains the coordinator's work.

<!-- chroxy-required-rule:end git-workflow -->
<!-- chroxy-required-rule:start code-style -->
## Code Style

### Server (packages/server/)

- ES modules (`import`/`export`)
- No TypeScript — plain JavaScript
- No semicolons
- Single quotes for strings
- EventEmitter pattern for component communication

### App (packages/app/)

- TypeScript (strict)
- Functional components with hooks
- Zustand for state management
- React Navigation for routing

### Tap targets — 44pt minimum (#3751 / #3914 / #4876 / #4893 / #5634)

Every interactive control (button, toggle, tab, tappable row or badge) must present at least a
**44×44 pt** hit area. This is the Apple HIG minimum for iOS and WCAG 2.1 SC 2.5.5 (Target Size,
AAA) for the web dashboard — WCAG 2.2's AA floor is only 24×24, but we hold the stricter 44 as
the floor on every surface. Android is stricter still: Material's minimum is 48dp, so prefer 48
in `packages/app` wherever the layout allows.

Before sizing UI controls, read [docs/ui-target-sizes.md](docs/ui-target-sizes.md) for implementation examples, preferring visible control growth over `hitSlop`. `hitSlop` is mobile-only; dashboard controls must use padding or spacing.

A control whose visible box is smaller than 44pt and which has no `hitSlop` is a bug, not a style
preference — all five issues above were filed and fixed as such. When you shrink a control's
padding or font size, re-check the resulting box.

<!-- chroxy-required-rule:end code-style -->
<!-- chroxy-required-rule:start testing-conventions -->
## Testing Conventions

### Every guard must be proven to fail — see [`docs/false-safety-guards.md`](docs/false-safety-guards.md)

**When you add or change a check, break the thing it protects and confirm it goes
red.** If you cannot make it fail, it is not a guard.

Before adding or reviewing a guard, read [docs/false-safety-guards.md](docs/false-safety-guards.md) for the recurring causes and catalogue.

**Don't put a count here.** This sentence used to carry one, and the catalogue
had already grown past it twice before anyone noticed — a hardcoded number
beside a growing set, which is the first cause below. The catalogue says so
itself: consult the entries, not a tally that is stale the moment one merges.

**Collapse to a boolean before asserting against file text.** A failing
`assert.match(subject, re)` carries the ENTIRE subject as the error's `actual`
— 124 KB of TAP for a one-line assertion, and it has wedged the runner
(`#7340`, catalogue entry 17). Write `assert.ok(re.test(src), 'message')`
instead; `assert.deepEqual` against a large array wants the same treatment (map
to the short field first). `#7401` swept the existing sites, and
`scripts/lib/assert-match-payload-guard.mjs` — installed via each
`tests/_setup.mjs` or `--import assert-match-payload-guard-hook.mjs`, in every
package that runs `node --test` (`#7413` extended the original server-only
install to `claude-hooks`, `protocol` and `design-tokens`) — bounds the
payload for anything that lands later, without ever changing a verdict.
Subjects a test wrote itself (a log, a generated script) are small and fine
as-is.

**Never pass `--test-force-exit`, and run what CI runs.** Every package that runs
`node --test` refuses it now (`scripts/lib/no-test-force-exit.mjs`, installed via
each `tests/_setup.mjs` or the `--import` hook) because it drops test
RESULTS — the tests run, up to a fifth of them never report, and the run still
exits 0 with `# fail 0` (`#7400`, catalogue entry 19). Nothing needs it: the
leaks that once required it were fixed in `#6027`/`#6042`, and it saves no wall
clock. A targeted local run is:

```bash
cd packages/server && node --import ./tests/_setup.mjs --experimental-test-module-mocks --test tests/<file>.test.js
```

If that hangs after printing its summary, the file leaks a handle — tear it down
in the test. That is the same leak CI will hit, and force-exiting hides it.

Check the **exit code**, not the output — and note `cmd | grep -c FAIL` reports
`grep`'s status, not the script's. Then check the mutant went **red, legibly,
and fast** — `!= 0` also accepts hung, crashed-before-start and
killed-by-timeout, which read as flake rather than as a finding. Restore mutations with `cp` from a backup,
never `git checkout --`, which eats unrelated uncommitted work.

### Server tests must not touch real user state (#4633)

Every test that constructs a `SessionManager` **must** pass `stateFilePath` pointing at a temp file. Otherwise the manager defaults to `~/.chroxy/session-state.json` and the test silently clobbers your live state (this happened on 2026-05-30 — see `feedback_test_state_contamination.md`).

Two layers of defence are wired up:

1. **Sandbox guard** (`packages/server/tests/_setup.mjs`, loaded via `node --import`) — monkey-patches every `fs` function that takes a path and mutates the filesystem, across the sync, callback and `promises` surfaces, so any test write to the real `~/.chroxy/` or `~/.claude/` tree throws `CHROXY_TEST_SANDBOX`. The error includes the call site, so the next bare `new SessionManager()` fails loudly at the offending test.

   The method list is NOT written here, and not written in `_setup.mjs` either: it expands from the one table in `scripts/lib/test-fs-sandbox.mjs`, which `packages/claude-hooks/tests/_setup.mjs` installs from too (the two guards were separate hand-written lists that had drifted in both directions — #7267, #7268). Adding a row there installs the guard AND its proof; `tests/setup-sandbox-coverage.test.js` fails if `GUARDED ∪ EXEMPT` stops covering the live `fs` surface, so a Node upgrade that adds a path-taking mutator goes red rather than quietly widening the hole. The guard does not cover reads; since #9922 `_setup.mjs` keeps them off the developer's real config by giving every test process an isolated temp HOME.
2. **CI lint** (`packages/server/scripts/lint-tests-state-file-path.sh`) — fails the build if any `new SessionManager(...)` in `tests/` is missing `stateFilePath`. Run locally with `cd packages/server && ./scripts/lint-tests-state-file-path.sh`.

If you need to write to the real home for a legitimate reason (no current test does), set `process.env.CHROXY_TEST_ALLOW_REAL_HOME_WRITES = '1'` scoped to the test and restore it after. The sandbox guard MUST stay enabled in `package.json`.

### Provider session constructors must forward every BaseSession opt (#4797 / #5367)

Every class that extends `BaseSession` (or `JsonlSubprocessSession`, the middle layer above the subprocess providers) **must** forward every opt accepted by `BaseSession`'s constructor. Dropping one silently disables it on its way down — the "middle-layer trap" that has bitten three times (#3224, #3231, #4790) and is documented in project memory as `feedback_jsonl_subprocess_middle_layer.md`.

Since #5367, the canonical way to forward is the **picker**, not a hand-maintained parallel destructure: each subclass takes a single `constructor(opts = {})` and calls `super(buildBaseSessionOpts(opts, { ...overrides }))`, where `buildBaseSessionOpts` (in `base-session.js`) copies exactly the keys in the exported `BASE_SESSION_OPT_KEYS` array. Subclass-local opts are read off `opts` directly; per-subclass defaults (e.g. `provider`, `model`) go in the `overrides` bag (which wins). The single source of truth is `BASE_SESSION_OPT_KEYS` + the `BaseSession` ctor destructure — the lint asserts they stay equal.

The CI lint (`packages/server/scripts/lint-session-opt-forwarding.sh`) now: (1) asserts `BASE_SESSION_OPT_KEYS` equals the `BaseSession` ctor destructure (drift → fail), and (2) requires every subclass to forward via `super(buildBaseSessionOpts(...))` (or a rest-spread, or the legacy explicit `super({ ... })` which is still checked per-key) — a hand-rolled `super({ a, b })` that drops keys, or a `super(someOtherFn(opts))`, fails. Run locally with `cd packages/server && ./scripts/lint-session-opt-forwarding.sh`.

**When adding a new BaseSession opt:** add it to the `BaseSession` constructor destructure AND to `BASE_SESSION_OPT_KEYS` (same PR) — every picker subclass then inherits it for free. If an opt deliberately should not propagate to a particular subclass (rare), add `// lint-ignore-opt-forwarding: <key>` immediately above the class declaration and explain why.

<!-- chroxy-required-rule:end testing-conventions -->
<!-- chroxy-required-rule:start architecture -->
## Architecture

Server streams through `ws-server.js` → Cloudflare tunnel → mobile app / desktop dashboard:

- **Server:** `server-cli.js` → `sdk-session.js` (Agent SDK) or `cli-session.js` (legacy `claude -p`). Provider selected via `providers.js` registry.
- **Shared:** `ws-server.js` (WebSocket + auth + E2E encryption), `tunnel/` (Cloudflare), `session-manager.js`, `providers.js`, `config.js`, `push.js`
- **Desktop:** Tauri tray app wrapping the web dashboard served by the server
- **App:** ConnectScreen → SessionScreen (ChatView + TerminalView), Zustand store (`connection.ts`)

For component tables, WS protocol messages, data flow diagrams, and file listings: see `docs/architecture/reference.md`

### Security model

- [`docs/security/bearer-token-authority.md`](docs/security/bearer-token-authority.md) — token classes (primary / pairing-bound / hook secret), what each one grants, and the checklist for adding new endpoints. Read this before touching `ws-auth.js`, `ws-permissions.js`, `pairing.js`, or any new HTTP route that touches session state.
- [`docs/security/permission-floor.md`](docs/security/permission-floor.md) — the protected-path / secret-read floor: what it covers, why it beats every lenient mode (`auto` / `acceptEdits` / a broad `allow` rule), and the fact that it must hold on BOTH the in-process and the hook-routed pipeline. Read this before touching `permission-floor.js`, `permission-manager.js`'s `handlePermission`, `ws-permissions.js`, or `hooks/permission-hook.sh` — the floor has exactly one implementation and adding a second is #7004 all over again.
- [`docs/security/encryption-threat-model.md`](docs/security/encryption-threat-model.md) — transport-layer (key exchange + message encryption) threat model.
- [`docs/security/spawned-binary-provenance.md`](docs/security/spawned-binary-provenance.md) — provider-binary integrity + macOS quarantine preflight (`verify-binary.js`) and the supply-chain threat model. Read this before touching `utils/verify-binary.js`, `utils/preflight.js`, `utils/resolve-binary.js`, or any provider `resolvedBinary`/spawn path.

<!-- chroxy-required-rule:end architecture -->
<!-- chroxy-required-rule:start dev-commands -->
## Dev Commands

```bash
# Server (use Node 22.13 or later in the 22 line!)
PATH="/opt/homebrew/opt/node@22/bin:$PATH" npm run server:dev

# App — start Metro dev server (from packages/app/)
npx expo start

# Test client (validate server without mobile app)
node packages/server/src/test-client.js wss://your-url
```

### App Dev Builds (EAS)

Before setting up or rebuilding the app dev client, read [docs/eas-dev-builds.md](docs/eas-dev-builds.md) for EAS setup, build commands and daily development workflows.

<!-- chroxy-required-rule:end dev-commands -->
<!-- chroxy-required-rule:start ui-verification-with-maestro -->
## UI Verification with Maestro

When you modify app components (screens, UI elements, styling), verify with Maestro.

Before changing app UI, read [docs/ui-verification-maestro.md](docs/ui-verification-maestro.md) for prerequisites, verification steps, flows, fixture seeding and gotchas.

<!-- chroxy-required-rule:end ui-verification-with-maestro -->
<!-- chroxy-required-rule:start repo-memory-mcp -->
## Repo Memory MCP

This repo has the `repo-memory` MCP server configured, with ~1,500 files pre-indexed (AST summaries) and a `post-merge` hook that keeps the cache warm. Use it to avoid re-reading files and save tokens — it is heavily underused (the cache is warm but agents rarely call it).

### Exploration protocol — try repo-memory before Read/grep

- **Before you `Read` a file, call `get_file_summary`** — it returns exports, imports, purpose, and line count for a fraction of a full Read (a summary runs ~150–400 tokens; a full Read of a large file is several thousand). Use `batch_file_summaries` for several related files at once (preferred over N× `get_file_summary`).
- **Before you grep for a concept** (auth, validation, tunnel, pairing…), call `search_by_purpose`.
- Use `get_related_files` to find what else to look at, and `get_dependency_graph` to trace imports/dependents (useful for review-impact checks).
- `get_project_map` for structure/entry points at the start of a task; `get_changed_files` to see what moved since the last session.

### When to Read the full file anyway

Read the full file (not just the summary) when you need exact implementation details, control flow, or to write code that matches the file's style — or when a summary returns `suggestFullRead: true` (low-quality summary, read instead).

### Subagents

Spawned subagents get a fresh context and **do not inherit this guidance** — when a skill or prompt launches an exploration/review subagent, repeat the exploration protocol in that subagent's prompt (the exploration-heavy skills already do). `get_token_report` summarizes savings; the `repo-memory report` CLI reads the same data at zero token cost.

<!-- chroxy-required-rule:end repo-memory-mcp -->
<!-- chroxy-required-rule:start reference -->
## Reference

For detailed component tables, WebSocket protocol messages, file listings, and state management details: see [`docs/architecture/reference.md`](docs/architecture/reference.md)

<!-- chroxy-required-rule:end reference -->
---

*Last Updated: 2026-07-02*
*Version: 0.11.19*
