# Dev-workflow skills (the `/skill` registry)

> **Heads up — "skills" means two unrelated things in Chroxy.** This page is about the **dev-workflow `/skill` system**: slash-command playbooks (like `/full-review`, `/check-pr`, `/create-issue`) used by people *building* Chroxy, compiled into each coding agent's native custom-command format. They are a **contributor tool** and have **no runtime role** — they never touch a Chroxy session.
>
> The *other* "skills" are **[runtime skills](skills.md)**: Markdown files in `~/.chroxy/skills/` that Chroxy injects into a live session's prompt. If you're a Chroxy *user* wanting to shape model behaviour, you want those, not this page.

## What it is

Chroxy's development workflow is driven by reusable slash commands. Their neutral source lives in `.claude/commands/*.md`, and they are fetched/customized from a shared registry (`blamechris/skill-templates`) via a `/skill` client — think `npm`/`brew`, but for `.claude/commands/*.md`. There is no push-deploy: skills install **on demand**.

```
/skill add <name>       # resolve from the registry → fetch generic/<name>.md →
                        #   fill its {{CUSTOMIZE}} markers from this repo's
                        #   AGENTS.md + .claude/skill-profile.md + code →
                        #   write .claude/commands/<name>.md → compile to native
                        #   targets → record in .claude/skills.lock
/skill list             # what's installed
/skill outdated         # which installed skills drifted from their template
/skill update [name]    # refresh a drifted skill
/skill remove <name>    # uninstall
```

**Install-on-miss.** If `/X` is requested but not present, check the neutral source `.claude/commands/X.md`: if it's missing, the skill isn't installed — run `/skill add X`. If the source exists but the native artifact (`.claude/skills/X/SKILL.md`) is missing, it just wasn't compiled — run `node scripts/compile-skill-targets.mjs --name X`.

## Model-agnostic compile (multi-target)

`.claude/commands/<name>.md` is the provider-**neutral** source. `scripts/compile-skill-targets.mjs` compiles each skill into every coding agent's **native** custom-command format, so the same skill is first-party under whichever model drives development:

| Target | Output | Version-controlled? |
|--------|--------|---------------------|
| `claude` | `.claude/skills/<name>/SKILL.md` (the v2.1.x "skills" path — the legacy `.claude/commands/` slash-command discovery is broken upstream, so Claude loads from here) | ✅ in-repo |
| `gemini` | `.gemini/commands/<name>.toml` (TOML; `$ARGUMENTS` → `{{args}}`) | ✅ in-repo |
| `codex` | `~/.codex/prompts/<name>.md` (invoked `/prompts:<name>`; **user-global**, not project-scoped) | ❌ per-machine |
| `pi` | `~/.pi/agent/skills/<name>/SKILL.md` (invoked `/skill:<name>`; **user-global**, not project-scoped) | ❌ per-machine |

## Codex is opt-in and off by default

The active target list is the `targets:` line in `.claude/skill-profile.md`. **This repo ships `targets: claude, gemini`** — both in-repo and version-controlled. **`codex` is deliberately *not* in that default**, so a fresh clone never writes to an unaware machine's `~/.codex`.

That means a contributor driving Chroxy development *with Codex* gets none of the dev-workflow slash commands until they opt in. To get them, compile with the codex target explicitly:

```bash
# Compile every installed skill to the Codex prompt format (~/.codex/prompts/*.md)
node scripts/compile-skill-targets.mjs --targets codex

# ...or add codex to your local profile so future compiles include it (per-machine;
# don't commit this if you're the only Codex user — it would write to others' ~/.codex)
#   targets: claude, gemini, codex   in .claude/skill-profile.md
```

Codex reads these from `~/.codex/prompts/` and you invoke them as `/prompts:<name>`. (Codex CLI still supports `~/.codex/prompts/`; recent versions additionally ship a `~/.codex/skills/` directory — the emitter targets the stable prompts path.) Why user-global instead of in-repo like `gemini`? Codex custom prompts have no project-scoped location, so the emitter writes to `~/.codex` — which is exactly why it's kept out of the committed default (see the reject-outside-intended-dirs guard in `compile-skill-targets.mjs`).

With no `targets:` line the compiler falls back to `claude` only. After editing a skill's neutral source by hand, recompile: `node scripts/compile-skill-targets.mjs --name <name>` (`--dry-run` to preview).

### The drift gate (`--check`)

Forgetting that recompile used to be invisible: on `origin/main` the gate reported 11 problems — 10 artifacts whose bytes differed from their sources, plus `catchup`, which had a source and no compiled artifact at all, so that skill was not loadable (#7253). `.claude/skills/<name>/SKILL.md` is what Claude actually **loads**, so a stale artifact means the skill you edited is not the skill that runs.

```bash
node scripts/compile-skill-targets.mjs --check
```

Compiles the repo-local targets in memory and compares them against what is committed, exiting 1 and naming every offender. `Scripts Tests` runs it on every PR. It reports five conditions, because "do the bytes match?" alone would have passed `catchup`:

| | |
|---|---|
| `STALE` | the artifact differs from its source — recompile |
| `MISSING` | the source was never compiled |
| `UNEXPECTED` | an artifact exists for a target that now **skips** this skill (the compile path deletes these; `--check` only reports) |
| `ORPHAN` | an artifact whose `.claude/commands/<name>.md` is gone — it still loads as a skill |
| `UNGATED` | a repo-local target has committed artifacts but is not among the checked targets (a mangled `targets:` line degrades to `claude`, which would leave every `.gemini/commands/*.toml` unchecked) |

`--check` is strictly read-only and is a repo-wide gate, so it refuses `--name` (under which every artifact for a non-selected skill would read as an `ORPHAN`). It also refuses an unrecognised argument rather than ignoring it — a typo'd `--chekc` used to fall through to the **compile** path, rewriting every artifact and exiting 0.

It never touches `codex`/`pi`, which compile into `~/.codex` and `~/.pi`: per-machine, opt-in, and deliberately not version-controlled, so there is no committed state to compare against. Naming one in `--targets` is an **error**; inheriting one from the profile's `targets:` line **drops it with a logged note**, and if that leaves no repo-local target at all the gate refuses rather than reporting "in sync" over nothing.

### Discoverability hint

When you compile, `compile-skill-targets.mjs` prints a one-line hint if it detects an agent's home directory (`~/.codex`, `~/.pi`) whose target you did **not** select — a nudge so a Codex or Pi user doesn't silently miss the skills. (`~/.gemini` is **not** checked, because gemini compiles into the repo's `.gemini/commands/` and is in the default targets; a missing gemini skill is visible in the repo itself.) It never adds the target for you (that would write to a home dir you didn't ask about); it just tells you the flag to pass.

## Two things called skills

| | **Runtime skills** ([skills.md](skills.md)) | **Dev-workflow skills** (this page) |
|---|---|---|
| **Who it's for** | Chroxy **users** shaping model behaviour in a session | **Contributors** building Chroxy |
| **What it is** | Instruction snippets injected into the model's prompt | Slash-command playbooks (`/full-review`, `/check-pr`, …) |
| **Where it lives** | `~/.chroxy/skills/*.md` + `<repo>/.chroxy/skills/*.md` | `.claude/commands/*.md` → compiled to native targets |
| **Needs a running Chroxy?** | **Yes** — injected at session start | **No** — a build-time authoring tool |
| **Provider-agnostic?** | **Yes** — injected for any provider (with optional `providers:` scoping) | Compiled per coding agent (claude / gemini / codex / pi) |
| **How invoked** | Auto-injected; listed via `list_skills` | `/full-review` etc. in your coding agent |
| **Source of truth** | Your files | The `blamechris/skill-templates` registry via `/skill` |

## A third, external "skills": Pi Coding Agent

The [Pi Coding Agent](https://github.com/earendil-works/pi) has its own "skills" ecosystem — a **separate, external** system that does not interoperate with either Chroxy system above. Emitting Chroxy's dev-workflow skills into Pi's native format is supported via the `pi` compile target (`#6573`).

## See also

- [`docs/skills.md`](skills.md) — runtime skills (the user-facing, session-injected system).
- `AGENTS.md` → **Skills (pull-based registry)** — the authored contributor-facing operational detail; `CLAUDE.md` and `GEMINI.md` import it.

## Contributor instruction reference

### Skills (pull-based registry)

> **"Skills" is overloaded in Chroxy — this section is the DEV-WORKFLOW `/skill` system**
> (authoring/reviewing commands like `/full-review`, compiled into each coding agent's native
> format for people *building* Chroxy). It is unrelated to **runtime skills**
> (`~/.chroxy/skills/*.md`, injected into a live session's prompt). User-facing docs:
> [docs/dev-workflow-skills.md](dev-workflow-skills.md) (this system) and
> [docs/skills.md](skills.md) (runtime). This section stays the operational source of truth
> for the dev-workflow system; both docs link back here in the authored `AGENTS.md`.

Skills live in the `blamechris/skill-templates` **registry** and install **on demand** via the
`/skill` client — think `npm`/`brew` for `.claude/commands/*.md`. There is no push-deploy and no
`sync.sh`; the old push/`customizations/` workflow is retired.

- **`/skill add <name>`** — resolve from the registry → fetch `generic/<name>.md` → fill its
  `{{CUSTOMIZE: ...}}` markers from this repo's `AGENTS.md` + `.claude/skill-profile.md` + code →
  write a version-stamped `.claude/commands/<name>.md` → **compile to native targets** → record
  in `.claude/skills.lock`.
- **`/skill list` / `/skill outdated` / `/skill update [name]` / `/skill remove <name>`** — manage installed skills.
- **Install-on-miss is a rule:** if `/X` is requested but unavailable, distinguish two
  cases by the **neutral source** `.claude/commands/X.md`: if it's missing, the skill isn't
  installed — run `/skill add X` (fetch + customize + compile). If the source exists but the
  native artifact (`.claude/skills/X/SKILL.md`) is missing, it's just not compiled — run
  `node scripts/compile-skill-targets.mjs --name X` (no registry fetch needed). Then invoke.

**Model-agnostic compile (multi-target).** `.claude/commands/<name>.md` is the provider-NEUTRAL
source; `scripts/compile-skill-targets.mjs` compiles each skill into every coding agent's NATIVE
custom-command format, so the same skill is first-party under whichever model you drive:
- **claude** → `.claude/skills/<name>/SKILL.md` (the v2.1.x "skills" path; the legacy
  `.claude/commands/` slash-command discovery is broken — GH anthropics/claude-code#31846 — so
  Claude loads from `.claude/skills/`). *Version-controlled.*
- **gemini** → `.gemini/commands/<name>.toml` (TOML; `$ARGUMENTS`→`{{args}}`). *Version-controlled.*
- **codex** *(opt-in)* → `~/.codex/prompts/<name>.md` (invoked `/prompts:<name>`; user-global,
  not version-controlled). Codex CLI still supports `~/.codex/prompts/` (recent versions also ship
  a `~/.codex/skills/` dir); the emitter targets the stable prompts path. Off by default — the
  compiler prints a hint if `~/.codex` exists but `codex` isn't a selected target.
- **pi** *(opt-in)* → `~/.pi/agent/skills/<name>/SKILL.md` (Pi Coding Agent, `earendil-works/pi`;
  invoked `/skill:<name>`; user-global, not version-controlled). Markdown + YAML frontmatter
  (`name` + `description`) like the claude target, but Pi **appends** invocation args as
  `User: <args>` rather than substituting inline — so `$ARGUMENTS`/`$N` in the body pass through
  literally and the compiler `warn`s if a body uses them. Off by default — the compiler prints a
  hint if `~/.pi` exists but `pi` isn't a selected target. (#6573)

The active target list is the `targets:` line in `.claude/skill-profile.md` (this repo:
`claude, gemini` — both in-repo/version-controlled; codex and pi are per-machine opt-in via
`--targets codex` / `--targets pi`, kept out of the committed default so a clone never writes to an
unaware machine's `~/.codex` or `~/.pi`). With no `targets:` line the compiler falls back to
`claude` only and `/skill` prompts you. After editing a skill's generic source by hand, recompile:
`node scripts/compile-skill-targets.mjs --name <name>` (`--dry-run` to preview).

**Forgetting to recompile is a CI failure, not a silent one (#7253).** `Scripts Tests` runs
`node scripts/compile-skill-targets.mjs --check`, which compiles the repo-local targets in memory
and compares them against what is committed — the compiled-artifact drift gate. It fails on an
artifact whose bytes differ from its source, one that was never compiled, one left behind for a
target that now skips the skill, one whose source was deleted, and on a repo-local target that has
committed artifacts but is not being checked. It writes nothing, and it refuses `codex`/`pi`
outright: those compile into `~/.codex` and `~/.pi`, which are per-machine and must never be
touched by CI. The compiled skills are executable instruction artifacts — `.claude/skills/<name>/SKILL.md`
is what Claude actually *loads*, so a stale artifact means the skill you edited is not the skill
that runs.

This repo carries `.claude/skill-profile.md` (the customization profile + `targets:`) and
`.claude/skills.lock` (what's installed, at which template hash). Maintainers edit templates in
the registry's `generic/` and run its `scripts/build-index.sh`; consumers pick changes up on the
next `/skill update`. **Registry follow-up:** the multi-target compile step should also land in the
registry's `generic/skill.md` so other repos inherit it (this repo's `/skill` is ahead of the
template until then).
