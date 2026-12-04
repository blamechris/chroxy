#!/usr/bin/env bash
#
# install-chromium-libs.test.sh — tests for scripts/install-chromium-libs.sh (#9487).
#
# The script decides whether the Dashboard Smoke job touches apt at all. Two
# things must hold and neither is visible in a green CI run: with nothing
# missing there is ZERO apt/sudo traffic, and a lister that fails or crashes is
# never read as "nothing missing". Both are asserted here by recording every
# call the script makes to fake `timeout`, `sudo` and `apt-get`.
#
# The fakes live ONLY in a mktemp directory placed first on PATH; nothing is
# planted in a real tool dir. `timeout` is faked too because macOS has none.
#
# Run from repo root:  bash scripts/__tests__/install-chromium-libs.test.sh
# Exit status: 0 if all cases pass, 1 otherwise.
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPT="$REPO_ROOT/scripts/install-chromium-libs.sh"

# Every case must run: a harness whose cases stop executing reports
# "passed: 0 failed: 0" and exits 0 (#7653).
EXPECTED_CASES=38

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

TMP="$(mktemp -d "${TMPDIR:-/tmp}/install-chromium-libs.XXXXXX")" || exit 1
trap 'rm -rf "$TMP"' EXIT
FAKEBIN="$TMP/bin"
mkdir -p "$FAKEBIN"

# timeout: the real call shape is `timeout -k N SECS cmd...`. Anything else
# fails loudly (exit 99, recorded) so a future change to the real call shape goes
# red instead of misbehaving. This fake never returns 124 and never times
# anything out: that is behaviourally equivalent for the script under test,
# which treats EVERY non-zero status (124 from a real timeout included) as one
# failed attempt.
cat > "$FAKEBIN/timeout" <<'FAKE'
#!/usr/bin/env bash
if [ "$#" -lt 4 ] || [ "$1" != "-k" ] || ! [[ "$2" =~ ^[0-9]+$ ]] || ! [[ "$3" =~ ^[0-9]+$ ]]; then
  echo "timeout BADSHAPE $*" >> "$FAKE_LOG"
  exit 99
fi
shift 3
exec "$@"
FAKE
# sudo: record, then behave as apt: `update` fails its first FAKE_UPDATE_FAILS
# calls and `install` its first FAKE_INSTALL_FAILS calls.
cat > "$FAKEBIN/sudo" <<'FAKE'
#!/usr/bin/env bash
echo "sudo $*" >> "$FAKE_LOG"
if [ "$1" = "apt-get" ] && [ "$2" = "update" ]; then
  n=$(grep -c '^sudo apt-get update' "$FAKE_LOG")
  [ "$n" -le "${FAKE_UPDATE_FAILS:-0}" ] && exit 100
fi
if [ "$1" = "apt-get" ] && [ "$2" = "install" ]; then
  n=$(grep -c '^sudo apt-get install' "$FAKE_LOG")
  [ "$n" -le "${FAKE_INSTALL_FAILS:-0}" ] && exit 100
fi
exit 0
FAKE
# apt-get on PATH must never be reached directly; record it if it is.
cat > "$FAKEBIN/apt-get" <<'FAKE'
#!/usr/bin/env bash
echo "apt-get $*" >> "$FAKE_LOG"
exit 0
FAKE
# node: runs the stub "mjs" (a bash script) the default-lister case places beside
# the copied installer, and records the path it was handed, to prove it arrives
# as ONE argument.
cat > "$FAKEBIN/node" <<'FAKE'
#!/usr/bin/env bash
echo "node $1" >> "$NODE_LOG"
exec bash "$@"
FAKE
chmod +x "$FAKEBIN/timeout" "$FAKEBIN/sudo" "$FAKEBIN/apt-get" "$FAKEBIN/node"

mklister() { # name, body
  printf '#!/usr/bin/env bash\n%s\n' "$2" > "$TMP/$1"
  chmod +x "$TMP/$1"
}
mklister l-empty 'echo "OK 3"'
mklister l-two 'printf "libgbm1\nlibnss3\nOK 3\n"'
mklister l-silent ':'
mklister l-nomarker 'printf "libgbm1\nlibnss3\n"'
mklister l-ok0 'echo "OK 0"'
mklister l-rc2 'echo "cannot determine" >&2; exit 2'
mklister l-crash 'echo libgbm1; exit 1'
mklister l-extra-ok 'printf "libgbm1\nOK 5\nOK 3\n"'
mklister l-dash 'printf "libgbm1\n-oDpkg::Options::=--force-all\nOK 3\n"'
mklister l-space 'printf "libgbm1\nlibnss3 libx\nOK 3\n"'
mklister l-xok 'printf "libgbm1\nxOK 5\n"'
mklister l-pkgok 'printf "libgbm1\npkg OK 5\n"'

# run <lister> [update_fails] [install_fails]: sets OUT, RC; the call log is $LOG.
run() {
  LOG="$TMP/log.$1.$RANDOM"
  : > "$LOG"
  OUT="$(PATH="$FAKEBIN:$PATH" FAKE_LOG="$LOG" FAKE_UPDATE_FAILS="${2:-0}" FAKE_INSTALL_FAILS="${3:-0}" \
    CHROMIUM_MISSING_LIBS_CMD="$TMP/$1" bash "$SCRIPT" 2>&1)"
  RC=$?
}
calls() { grep -c "$1" "$LOG" || true; }
has() { case "$OUT" in *"$1"*) return 0 ;; *) return 1 ;; esac; }
check() { if [ "$2" = ok ]; then pass "$1"; else fail "$1" "rc=$RC out=$OUT log=$(tr '\n' '|' < "$LOG")"; fi; }
ok_if() { if "$@"; then echo ok; else echo no; fi; }

echo "install-chromium-libs.sh (#9487)"

# (a) nothing missing
run l-empty
check "nothing missing: rc 0" "$(ok_if [ "$RC" -eq 0 ])"
check "nothing missing: ZERO apt/sudo calls" "$(ok_if [ ! -s "$LOG" ])"
check "nothing missing: prints the skip line" "$(ok_if has 'skipping apt entirely')"

# (b) two missing
run l-two
check "two missing: rc 0" "$(ok_if [ "$RC" -eq 0 ])"
check "two missing: exactly one update" "$(ok_if [ "$(calls 'apt-get update')" -eq 1 ])"
check "two missing: install names exactly those two" "$(ok_if grep -qx 'sudo apt-get install -y --no-install-recommends libgbm1 libnss3' "$LOG")"
check "two missing: update comes before install" "$(ok_if [ "$(head -1 "$LOG")" = 'sudo apt-get update' ])"
check "two missing: prints the missing list" "$(ok_if has libgbm1)"

# (c) first attempt fails, second succeeds
run l-two 1
check "retry: rc 0" "$(ok_if [ "$RC" -eq 0 ])"
check "retry: two updates" "$(ok_if [ "$(calls 'apt-get update')" -eq 2 ])"
check "retry: one install" "$(ok_if [ "$(calls 'apt-get install')" -eq 1 ])"
check "retry: reports the failed attempt" "$(ok_if has 'attempt 1 failed')"

# (d) both attempts fail
run l-two 2
check "both fail: rc 1" "$(ok_if [ "$RC" -eq 1 ])"
check "both fail: ::error:: line" "$(ok_if has '::error::could not install')"
check "both fail: exactly two updates, no install" "$(ok_if [ "$(calls 'apt-get update')" -eq 2 ] && [ "$(calls 'apt-get install')" -eq 0 ])"

# install (not just update) failing
run l-two 0 1
check "install fails once: rc 0" "$(ok_if [ "$RC" -eq 0 ])"
check "install fails once: two updates and two installs" "$(ok_if [ "$(calls 'apt-get update')" -eq 2 ] && [ "$(calls 'apt-get install')" -eq 2 ])"
run l-two 0 2
check "install fails twice: rc 1 with ::error::" "$(ok_if [ "$RC" -eq 1 ] && has '::error::could not install')"
check "install fails twice: two updates and two installs" "$(ok_if [ "$(calls 'apt-get update')" -eq 2 ] && [ "$(calls 'apt-get install')" -eq 2 ])"
check "no call used a malformed timeout shape" "$(ok_if [ "$(calls BADSHAPE)" -eq 0 ])"

# (e) lister exits 2
run l-rc2
check "lister rc 2: rc non-zero" "$(ok_if [ "$RC" -ne 0 ])"
check "lister rc 2: ZERO apt calls" "$(ok_if [ ! -s "$LOG" ])"
check "lister rc 2: ::error:: message names the lister" "$(ok_if has '::error::chromium-missing-libs lister failed')"
check "lister rc 2: does not claim nothing is missing" "$(ok_if [ "$(has 'skipping apt' && echo y)" != y ])"

# (f) lister crashes after printing a package
run l-crash
check "lister crash: rc non-zero" "$(ok_if [ "$RC" -ne 0 ])"
check "lister crash: ZERO apt calls (partial list not installed)" "$(ok_if [ ! -s "$LOG" ])"
check "lister crash: ::error:: message names the lister" "$(ok_if has '::error::chromium-missing-libs lister failed')"

# success marker: "did not run" must not read as "nothing missing"
run l-silent
check "silent lister (rc 0, no output): rc 1, zero apt calls, ::error::" "$(ok_if [ "$RC" -eq 1 ] && [ ! -s "$LOG" ] && has '::error::' && ! has 'skipping apt')"
run l-nomarker
check "packages but no OK line (rc 0): rc 1, zero apt calls" "$(ok_if [ "$RC" -eq 1 ] && [ ! -s "$LOG" ] && has '::error::')"
run l-ok0
check "OK 0: rc 1, zero apt calls" "$(ok_if [ "$RC" -eq 1 ] && [ ! -s "$LOG" ] && has '::error::')"

# every line before the marker must be a package name (#9505): a bad line is an
# error, never an argument to apt-get. The name parity with the lister's own
# grammar is asserted in chromium-missing-libs.test.mjs.
run l-extra-ok
check "extra OK line before the marker: rc 1, ::error:: naming it, zero apt calls" "$(ok_if [ "$RC" -eq 1 ] && [ ! -s "$LOG" ] && has "::error::" && has "'OK 5'")"
run l-dash
check "option-shaped line: rc 1, ::error:: naming it, zero apt calls" "$(ok_if [ "$RC" -eq 1 ] && [ ! -s "$LOG" ] && has "::error::" && has "'-oDpkg::Options::=--force-all'")"
run l-space
check "line with whitespace: rc 1, ::error:: naming it, zero apt calls" "$(ok_if [ "$RC" -eq 1 ] && [ ! -s "$LOG" ] && has "::error::" && has "'libnss3 libx'")"
# the marker is anchored: a last line that merely CONTAINS 'OK <N>' is not it
run l-xok
check "last line xOK 5 is not the marker: rc 1, zero apt calls" "$(ok_if [ "$RC" -eq 1 ] && [ ! -s "$LOG" ] && has '::error::')"
run l-pkgok
check "last line 'pkg OK 5' is not the marker: rc 1, zero apt calls" "$(ok_if [ "$RC" -eq 1 ] && [ ! -s "$LOG" ] && has '::error::')"

# whitespace-only override: empty argv
LOG="$TMP/log.ws"; : > "$LOG"
OUT="$(PATH="$FAKEBIN:$PATH" FAKE_LOG="$LOG" CHROMIUM_MISSING_LIBS_CMD='   ' bash "$SCRIPT" 2>&1)"; RC=$?
check "whitespace-only override: rc 1 with ::error::, zero apt calls" "$(ok_if [ "$RC" -eq 1 ] && [ ! -s "$LOG" ] && has '::error::')"

# default lister argv survives a directory name containing a space
SPACED="$TMP/dir with space/scripts"
mkdir -p "$SPACED"
cp "$SCRIPT" "$SPACED/install-chromium-libs.sh"
printf 'echo "OK 3"\n' > "$SPACED/chromium-missing-libs.mjs"
LOG="$TMP/log.space"; : > "$LOG"; NLOG="$TMP/nodelog"; : > "$NLOG"
OUT="$(PATH="$FAKEBIN:$PATH" FAKE_LOG="$LOG" NODE_LOG="$NLOG" bash "$SPACED/install-chromium-libs.sh" 2>&1)"; RC=$?
check "spaced dir, default lister: rc 0 and skip line" "$(ok_if [ "$RC" -eq 0 ] && has 'skipping apt entirely')"
check "spaced dir, default lister: the path reached node as ONE argument" "$(ok_if grep -q '^node .*/dir with space/scripts/chromium-missing-libs.mjs$' "$NLOG")"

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
