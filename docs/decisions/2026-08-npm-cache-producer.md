# The hosted npm cache is produced by `dashboard-smoke`

**Date**: 2026-08-26
**Issue**: #7386 (follow-on from #7383 / #7385)
**Status**: decided — adopt, at no cost
**Touches**: `.github/workflows/ci.yml` (`dashboard-smoke`, `runner-target.outputs.npmcache`),
`.github/workflows/nightly-k8s-integration.yml`, `.github/workflows/release.yml`
**Pinned by**: `packages/server/tests/ci-npm-cache-routing.test.js`

## The question

#7385 fixed a real blocker: `actions/setup-node`'s `cache: npm` was making every
self-hosted job download and unpack a **521 MB** `actions/cache` tarball over a
`~/.npm` that was **already 2.2 GB and warm**. On `chroxy-linux-winbox-01` that
download stalled at `Received 0 of 521063625 (0.0%), 0.0 MBs/sec` until the job
burned its whole timeout, and the cancellation rendered as `fail`.

The fix routed the cache on the same predicate as the runner: empty on the
self-hosted pool, `npm` on GitHub-hosted runners (fork PRs). Correct — but
`actions/setup-node` keys its cache on `RUNNER_OS`/`RUNNER_ARCH`, **not** on which
pool the runner belongs to. So who saves the `node-cache-Linux-x64-npm-*` entry
that fork PRs restore?

Only a job that is **GitHub-hosted** *and* runs on **`main`**. A fork PR cannot
help the next one: GitHub scopes a PR's cache *writes* to that PR's own ref, so a
fork that cold-installs and saves populates a scope nothing else can read. There
is no self-healing here.

## Decision: cache `dashboard-smoke`. It was already the job we would have added.

The first draft of this record accepted the gap, on the reasoning that closing it
meant paying for a hosted job on every push to `main`. **That premise was wrong,
and it is the whole reason this is a short document.** `ci.yml`'s
`dashboard-smoke` already:

- runs on `ubuntu-24.04` — GitHub-hosted, x86_64, deliberately pinned there for
  Playwright and explicitly *not* routed through `runner-target`;
- has no `if:` and no `needs:`, and `ci.yml` triggers on `push: branches: [main]`;
- runs a root `npm ci`.

It simply declared no `cache:`, so it **cold-installed the whole monorepo on every
run and saved nothing**. Adding `cache: npm` with the `**/package-lock.json` key makes it
the producer at **no meaningful cost to the job**.

### Measured, after the fact — and it corrects this record's first claim

This section originally said the change *makes the job faster*, so the cost was
"negative". Measured on the first post-merge run against the two before it, that
is **wrong**:

Per step, which is the only level at which this is attributable:

| step | with cache (`f2129e6d3`) | no cache (`1674dba8e` / `4514acc2a`) |
|---|---|---|
| setup-node (restore) | 7 s | 0–3 s |
| Install dependencies (`npm ci`) | 30 s | 35 s / 36 s |
| *Build dashboard* | *9 s* | *12 s / 13 s* |
| *Install Playwright chromium* | *27 s* | *22 s / 20 s* |
| **total job** | **97 s** | **93 s / 95 s** |

**The cache itself is a wash**: it costs ~4–7 s in the restore and saves ~5–6 s
in `npm ci`. The +2–4 s in the job TOTAL is not attributable to it — it is in the
italicised steps, which the cache does not touch (Playwright's chromium download
ran 5–7 s slower on that run, partly offset by Build dashboard running 3–4 s
faster). Ordinary run-to-run variance. An earlier draft of this section billed
that residual to the cache and called it "marginally on the wrong side"; the
arithmetic never supported it (−6 s + 5 s predicts ~93 s, not 97 s), which is
what gives it away.

**One cost here is UNMEASURED and should not be glossed.** Every run above was a
cache HIT, and a hit does not save. The run that actually *produces* — the one
right after a lockfile change — additionally compresses and uploads ~497 MB in
the post-`setup-node` step. Every recent producer run (six consecutive nightlies)
hit the key, so there is no measured save to quote, and none is invented here. It
is paid once per lockfile change, not per push.

The reason is worth carrying, because it caps what cache-warming can ever buy
here: `~/.npm` is npm's **download** cache. `npm ci` still extracts and links all
1353 packages either way, and that is what dominates the 29–35 s. The cache
removes network fetch, not install work.

So the argument for doing this is **not** "it is free because the job gets
faster". It is:

- the cache's own cost on this job is ~zero (restore ≈ `npm ci` saving), plus an
  unmeasured post-step upload on the rarer save runs, and
- a *dedicated* warm job would cost a whole additional hosted job per push.

Same conclusion, honest reason. The producer function itself is unaffected: on a
key MISS — the case that matters, right after a lockfile change — the job saves
the new entry. On a hit it correctly does not re-save (`Cache hit occurred on the
primary key …, not saving cache`), which is why the first post-merge run produced
no new entry.

`nightly-k8s-integration.yml` (hosted, `refs/heads/main`, 06:00 UTC) remains a
second producer. It is the fallback: it re-saves after the 7-day eviction on a
quiet week, and covers a run where the push producer is skipped.

## What this does NOT fix, and nothing can

A fork PR that **itself changes a `package-lock.json`** has a cache key that
exists in no readable scope, and no producer will ever create it — a producer on
`main` builds `main`'s key, not the PR's. No `restore-keys` are configured, so
there is no partial fallback either. **Such a PR cold-installs on every push, for
its whole life.** A dependency-bump PR from a contributor is exactly that shape.

This is expected, costs a couple of minutes per job, and does not fail. It is
written up for contributors in `CONTRIBUTING.md` so nobody spends time hunting a
bug that isn't there. Adding `restore-keys` would give partial hits, at the cost
of restoring a stale tree over the correct one — not worth it for a
`~/.npm` cache the subsequent `npm ci` reconciles anyway.

## The invariants, and why they are guards rather than prose

Three comments used to carry "keep the producer hosted / scheduled / cached". That
is the weakest possible form, and the trap here is sharper than "someone might
edit it":

> The all-workflows guard in `ci-npm-cache-routing.test.js` **requires** that a
> self-hosted job not hardcode an npm cache — correctly, that is #7383. So moving
> a producer to the self-hosted pool would make **CI itself demand** the removal
> of its `cache: npm` line. The change would go green while deleting the producer.

A guard that drives the defect next to it needs a counterpart. `ci-npm-cache-routing.test.js`
now asserts, **scoped to the property rather than to a roster of filenames**:

- at least one producer exists at all;
- at least one runs on a **push to main** (not merely `on: push:` — `release.yml`
  is `push: tags`, and its hosted jobs *do* carry `cache: npm`, so a loose check
  let `release.yml` stand in for the real producer. Measured: with the loose
  regex, deleting the real producer left the suite green);
- at least one runs on a **schedule**;
- no producer sits on a self-hosted runner — this fails *first*, and explains the
  trap above.

Swapping in an equivalent producer passes. Removing the last one fails.

`dashboard-smoke` is also the first and only entry in `ALLOWED_HARDCODED_CACHE`,
the named exception to "no setup-node step hardcodes `cache: npm`". That
allowlist is name-based by necessity — an exception has to name what it excepts —
and it carries a staleness check, so renaming the job fails the guard on purpose:
renaming the one job allowed to hardcode the cache is exactly when someone should
re-read why the exception exists.

## When to revisit

- **A contributor reports slow CI on a PR that does not touch a lockfile.** That
  should not happen now; if it does, a producer has been lost in a way the guards
  did not catch, and the guards need the missing assertion.
- **Lockfile-changing fork PRs become common enough to be a real drag.** The only
  remedy is `restore-keys`, with the stale-restore tradeoff above. Decide it
  deliberately; do not add them reflexively.
- **The 7-day eviction starts biting** — a week with no push to `main` and no
  nightly. Currently impossible while the nightly runs daily.

## The Windows cache: kept, and it is not dead config

There are **zero** `node-cache-Windows-*` entries in the repo's cache list. #7386
asked whether `release.yml`'s `desktop-windows` `cache: npm` should be dropped as
a permanent no-op. It should not.

The emptiness is explained, not contradictory. A tag-push run *does* save into
that tag's scope; `actions/cache` evicts after 7 days without access, and releases
here are months apart (v0.11.0 on 2026-08-15, v0.9.46 before it on 2026-06-21).
Any entry the last release wrote aged out long before the list was taken.

At the time of this decision, no *PR* had seen one because: CI's
`server-tests-windows` routed through `winrunner` to the self-hosted `chroxy-win`, where `npmcache` is empty; a fork PR
on `windows-latest` writes to its own isolated ref scope; and `release.yml` runs
on tag refs, whose caches a PR branch cannot read.

But a release **re-dispatched on an existing tag**
(`gh workflow run release.yml --ref vX.Y.Z`, a real workflow here) reads that
same tag scope and hits what the first run saved — provided the re-dispatch is inside the 7-day window, which is
the realistic case, since you re-dispatch to fix a failed release rather than
months later. Narrow value, not zero. The comment in `release.yml` says so, so the
next audit does not re-file it as a no-op — which is nearly what happened here.

### 2026-12-26: Windows server CI becomes a producer (#10016)

`server-tests-windows` now runs directly on GitHub-hosted `windows-latest` for
all events, matching the release image. It declares `cache: npm` with the same
`**/package-lock.json` dependency key as the Linux producer. It no longer uses
`runner-target.outputs.npmcache`, whose empty same-repo value is appropriate only
for the persistent self-hosted pool. Pushes to `main` can therefore produce the
Windows cache that PRs read; PR writes still stay in their isolated ref scope.
The earlier Windows cache observations above describe the pre-move routing.
At this point, `Desktop Rust Tests (Windows)` remained self-hosted and same-repo only.

### 2026-12-30: Windows desktop Rust CI moves to hosted Windows

`Desktop Rust Tests (Windows)` now runs on a fresh GitHub-hosted `windows-latest`
VM, retaining its same-repo/push gate. It restores no cargo cache: a restored
cache broke the hosted macOS Tauri build in #10275. Both Windows jobs now select
their hosted image directly, so the unused `runner-target.outputs.winrunner`
output and its self-hosted Windows routing have been removed.
