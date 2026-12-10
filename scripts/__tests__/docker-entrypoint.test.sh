#!/usr/bin/env bash
#
# docker-entrypoint.test.sh — tests for scripts/docker-entrypoint.sh (#7239).
#
# The entrypoint hardcoded `CONFIG_DIR="$HOME/.chroxy"` while the daemon honours
# CHROXY_CONFIG_DIR, so `docker run -e CHROXY_CONFIG_DIR=/data` split the
# container in two: the entrypoint wrote config.json to the mounted volume at
# ~/.chroxy, and the daemon read /data — an unmounted, ephemeral path — for
# everything else. The token survived by accident (the entrypoint exports
# API_TOKEN and server-cli falls back to it), which is exactly why the split was
# silent: the daemon started fine while every piece of persistent state was
# being destroyed on each restart.
#
# Strategy: run `prepare_config` for real, then assert WHICH directory the
# config landed in. The entrypoint's final `exec node /app/...` fails in this
# harness (that path does not exist outside the image) and that is fine — it
# happens strictly after prepare_config has written the file we assert on.
#
# No external test framework — same zero-dep convention as bump-version.test.sh.
#
# Run from repo root:
#   bash scripts/__tests__/docker-entrypoint.test.sh
#
# Exit status: 0 if all tests pass, 1 otherwise.
#
set -uo pipefail

# Size of a padding value passed as ONE argv/env string. Linux caps any single
# argument or environment string at MAX_ARG_STRLEN (32 pages = 131072 bytes),
# so a 400KB value fails exec with E2BIG ("Argument list too long") before the
# script under test even runs. 100000 bytes stays under that cap and is still
# larger than Linux's 64KiB default pipe buffer, so the SIGPIPE race remains
# reachable; macOS has no per-string cap and needs the larger value to beat
# XNU's pipe-buffer growth. File-based paddings are unaffected.
ARG_PAD_BYTES=$([ "$(uname -s)" = Linux ] && echo 100000 || echo 400000)

REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
ENTRYPOINT="$REPO_ROOT/scripts/docker-entrypoint.sh"

# Every case below must run. Without this, a harness whose cases stop executing
# prints "passed: 0  failed: 0" and exits 0 — "all cases passed" and "no case
# executed" are the same observable outcome, the second recurring cause in
# docs/false-safety-guards.md (#7653). Asserted EQUAL, not -ge, so removing a
# case is as loud as skipping one.
EXPECTED_CASES=9

PASS=0
FAIL=0
FAILED_TESTS=()

pass() { PASS=$((PASS + 1)); echo "  ok   - $1"; }
fail() {
  FAIL=$((FAIL + 1))
  FAILED_TESTS+=("$1")
  echo "  FAIL - $1"
  [ -n "${2:-}" ] && echo "         $2"
}

# Each case runs the entrypoint's `start` path in a subshell with an isolated
# HOME. CHROXY_CONFIG_DIR is set or unset EXPLICITLY every time — an inherited
# value from the developer's shell would make these assertions vacuous, which is
# the exact way a control stops controlling.
#
# The trailing `exec node /app/...` fails here (that path exists only in the
# image); it runs strictly after prepare_config has written the file asserted on.

echo "docker-entrypoint.sh (#7239)"

# --- 1. The bug: an override must be honoured ------------------------------
tmp="$(mktemp -d)"
(
  export HOME="$tmp/home"
  mkdir -p "$HOME"
  export ANTHROPIC_API_KEY="sk-ant-test"
  export CHROXY_CONFIG_DIR="$tmp/relocated"
  bash "$ENTRYPOINT" start >/dev/null 2>&1
)
if [ -f "$tmp/relocated/config.json" ]; then
  pass "CHROXY_CONFIG_DIR is honoured — config lands in the relocated root"
else
  fail "CHROXY_CONFIG_DIR is honoured — config lands in the relocated root" \
       "expected $tmp/relocated/config.json to exist"
fi

if [ ! -f "$tmp/home/.chroxy/config.json" ]; then
  pass "config does NOT also land in \$HOME/.chroxy (the split-brain)"
else
  fail "config does NOT also land in \$HOME/.chroxy (the split-brain)" \
       "entrypoint wrote to \$HOME/.chroxy while the daemon reads CHROXY_CONFIG_DIR"
fi
rm -rf "$tmp"

# --- 2. POSITIVE CONTROL: the default is unchanged -------------------------
# Proves the assertions above come from the override being honoured, not from
# the entrypoint having stopped writing config at all.
tmp="$(mktemp -d)"
(
  export HOME="$tmp/home"
  mkdir -p "$HOME"
  export ANTHROPIC_API_KEY="sk-ant-test"
  unset CHROXY_CONFIG_DIR
  bash "$ENTRYPOINT" start >/dev/null 2>&1
)
if [ -f "$tmp/home/.chroxy/config.json" ]; then
  pass "POSITIVE CONTROL: with no override, config still lands in \$HOME/.chroxy"
else
  fail "POSITIVE CONTROL: with no override, config still lands in \$HOME/.chroxy" \
       "expected $tmp/home/.chroxy/config.json to exist"
fi
rm -rf "$tmp"

# --- 3. Token preservation across restarts, in the relocated root ----------
# The entrypoint preserves an existing apiToken so a restart does not re-pair
# every device. That has to keep working at the relocated path, not just at the
# default one.
tmp="$(mktemp -d)"
(
  export HOME="$tmp/home"
  mkdir -p "$HOME"
  export ANTHROPIC_API_KEY="sk-ant-test"
  export CHROXY_CONFIG_DIR="$tmp/relocated"
  bash "$ENTRYPOINT" start >/dev/null 2>&1
)
first="$(node -e "process.stdout.write(require('$tmp/relocated/config.json').apiToken||'')" 2>/dev/null)"
(
  export HOME="$tmp/home"
  export ANTHROPIC_API_KEY="sk-ant-test"
  export CHROXY_CONFIG_DIR="$tmp/relocated"
  bash "$ENTRYPOINT" start >/dev/null 2>&1
)
second="$(node -e "process.stdout.write(require('$tmp/relocated/config.json').apiToken||'')" 2>/dev/null)"
if [ -n "$first" ] && [ "$first" = "$second" ]; then
  pass "the apiToken survives a restart in the relocated root"
else
  fail "the apiToken survives a restart in the relocated root" \
       "first='$first' second='$second'"
fi
rm -rf "$tmp"

# --- 4. Mode: the config file holds a token and must not be world-readable --
tmp="$(mktemp -d)"
(
  export HOME="$tmp/home"
  mkdir -p "$HOME"
  export ANTHROPIC_API_KEY="sk-ant-test"
  export CHROXY_CONFIG_DIR="$tmp/relocated"
  bash "$ENTRYPOINT" start >/dev/null 2>&1
)
# GNU and BSD stat disagree, and the obvious `stat -f … || stat -c …` is WRONG
# on Linux: GNU's `-f` is --file-system, so it does not fail — it prints a
# filesystem block, and the fallback then appends the real mode to it. Probe
# with the flag itself, discarding output, and only then read the value.
file_mode() {
  if stat -c '%a' "$1" >/dev/null 2>&1; then
    stat -c '%a' "$1"        # GNU coreutils
  else
    stat -f '%Lp' "$1"       # BSD / macOS
  fi
}
mode="$(file_mode "$tmp/relocated/config.json" 2>/dev/null)"
if [ "$mode" = "600" ]; then
  pass "the relocated config.json is chmod 600"
else
  fail "the relocated config.json is chmod 600" "got mode '$mode'"
fi
rm -rf "$tmp"

# --- 5. WORKSPACE_PATH containment: a system-directory path is blocked -----
# Baseline positive control for the #7907 fix below — no prior case in this
# harness exercised the WORKSPACE_PATH containment check at all.
tmp="$(mktemp -d)"
out=$(
  export HOME="$tmp/home"
  mkdir -p "$HOME"
  export ANTHROPIC_API_KEY="sk-ant-test"
  export WORKSPACE_PATH="/etc/foo"
  bash "$ENTRYPOINT" start 2>&1
)
if grep -qF "resolves to a system directory" <<<"$out"; then
  pass "WORKSPACE_PATH under /etc is blocked"
else
  fail "WORKSPACE_PATH under /etc is blocked" "output: $out"
fi
rm -rf "$tmp"

# --- 6. #7907 — the containment check survives pipefail+SIGPIPE ------------
# scripts/docker-entrypoint.sh runs under `set -euo pipefail` (line 2). The
# containment check used to be
#   echo "$resolved_path" | grep -q "^${prefix}/"
# grep -q exits the instant it finds a match, without draining the rest of
# its stdin; if the producer (echo) is still writing when that happens,
# SIGPIPE hits it, and pipefail promotes that broken-pipe write error into
# the whole pipeline's exit status — even though grep itself matched. For an
# ordinary short WORKSPACE_PATH this can't race (the whole write fits in one
# syscall), but a value with an embedded newline followed by a large amount
# of trailing data reproduces it reliably: the first LINE is a genuine match
# ("/etc/x"), grep matches and exits immediately, and the shell is still
# mid-write on the remaining ~400KB when the pipe closes. Reproduced 5/5
# against the pre-fix script (see the PR body for the transcript); the fix
# (`grep -q "^${prefix}/" <<<"$resolved_path"`) hands grep the data directly,
# so there is no separate writer process for SIGPIPE to land on.
tmp="$(mktemp -d)"
# Generated via python3 (matches the sibling >390KB-padding cases in
# bump-version.test.sh / require-review-before-merge.test.sh /
# lint-no-raw-color-literals.test.sh / verify-entitlements.test.sh) rather
# than `printf 'p%.0s' $(seq 1 400000)`: the latter word-splits `seq`'s
# 400,000-line output into 400,000 unquoted shell words, which is needless
# arg-count blowup for a single padding string (flagged in review).
pad="$(python3 -c "import sys; sys.stdout.write('p' * int(sys.argv[1]))" "$ARG_PAD_BYTES")"
workspace_path="/etc/x
$pad"
out=$(
  export HOME="$tmp/home"
  mkdir -p "$HOME"
  export ANTHROPIC_API_KEY="sk-ant-test"
  export WORKSPACE_PATH="$workspace_path"
  bash "$ENTRYPOINT" start 2>&1
)
if grep -qF "resolves to a system directory" <<<"$out"; then
  pass "#7907 — WORKSPACE_PATH containment survives pipefail+SIGPIPE on a >64KB value"
else
  fail "#7907 — WORKSPACE_PATH containment survives pipefail+SIGPIPE on a >64KB value" \
       "the system-directory path was NOT blocked — guard silently skipped"
fi
rm -rf "$tmp"

# --- 8. #8235: a missing ANTHROPIC_API_KEY no longer stops `start` here -----
# The entrypoint used to exit 1 before preflight while `doctor` reported "All
# checks passed". The credential decision now lives in doctor's preflight (which
# `chroxy start` also runs), so the entrypoint must carry on and write config.
tmp="$(mktemp -d)"
out=$(
  export HOME="$tmp/home"
  mkdir -p "$HOME"
  unset ANTHROPIC_API_KEY
  unset CHROXY_CONFIG_DIR
  bash "$ENTRYPOINT" start 2>&1
)
if [ -f "$tmp/home/.chroxy/config.json" ]; then
  pass "#8235 — start without ANTHROPIC_API_KEY still reaches config write (preflight decides)"
else
  fail "#8235 — start without ANTHROPIC_API_KEY still reaches config write (preflight decides)" \
       "entrypoint stopped before writing config: $out"
fi
if ! grep -qF "ANTHROPIC_API_KEY is required" <<<"$out"; then
  pass "#8235 — entrypoint no longer prints its own ANTHROPIC_API_KEY-required error"
else
  fail "#8235 — entrypoint no longer prints its own ANTHROPIC_API_KEY-required error" \
       "$out"
fi
rm -rf "$tmp"

echo ""
echo "passed: $PASS  failed: $FAIL"
BROKEN=0
if [ "$FAIL" -gt 0 ]; then
  for t in "${FAILED_TESTS[@]}"; do echo "  - $t"; done
  BROKEN=1
fi
if [ "$((PASS + FAIL))" -ne "$EXPECTED_CASES" ]; then
  echo "HARNESS BROKEN: ran $((PASS + FAIL)) cases, expected $EXPECTED_CASES — a case stopped executing"
  BROKEN=1
fi
[ "$BROKEN" -eq 0 ] || exit 1
exit 0
