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
EXPECTED_CASES=22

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

# timeout: drop `-k N SECS`, run the rest.
cat > "$FAKEBIN/timeout" <<'FAKE'
#!/usr/bin/env bash
shift 3
exec "$@"
FAKE
# sudo: record, then behave as apt: `update` fails its first FAKE_UPDATE_FAILS calls.
cat > "$FAKEBIN/sudo" <<'FAKE'
#!/usr/bin/env bash
echo "sudo $*" >> "$FAKE_LOG"
if [ "$1" = "apt-get" ] && [ "$2" = "update" ]; then
  n=$(grep -c '^sudo apt-get update' "$FAKE_LOG")
  [ "$n" -le "${FAKE_UPDATE_FAILS:-0}" ] && exit 100
fi
exit 0
FAKE
# apt-get on PATH must never be reached directly; record it if it is.
cat > "$FAKEBIN/apt-get" <<'FAKE'
#!/usr/bin/env bash
echo "apt-get $*" >> "$FAKE_LOG"
exit 0
FAKE
chmod +x "$FAKEBIN/timeout" "$FAKEBIN/sudo" "$FAKEBIN/apt-get"

mklister() { # name, body
  printf '#!/usr/bin/env bash\n%s\n' "$2" > "$TMP/$1"
  chmod +x "$TMP/$1"
}
mklister l-empty ':'
mklister l-two 'printf "libgbm1\nlibnss3\n"'
mklister l-rc2 'echo "cannot determine" >&2; exit 2'
mklister l-crash 'echo libgbm1; exit 1'

# run <lister> [update_fails]: sets OUT, RC; the call log is $LOG.
run() {
  LOG="$TMP/log.$1.$RANDOM"
  : > "$LOG"
  OUT="$(PATH="$FAKEBIN:$PATH" FAKE_LOG="$LOG" FAKE_UPDATE_FAILS="${2:-0}" \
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

# (e) lister exits 2
run l-rc2
check "lister rc 2: rc non-zero" "$(ok_if [ "$RC" -ne 0 ])"
check "lister rc 2: ZERO apt calls" "$(ok_if [ ! -s "$LOG" ])"
check "lister rc 2: message names the lister" "$(ok_if has 'chromium-missing-libs lister failed')"
check "lister rc 2: does not claim nothing is missing" "$(ok_if [ "$(has 'skipping apt' && echo y)" != y ])"

# (f) lister crashes after printing a package
run l-crash
check "lister crash: rc non-zero" "$(ok_if [ "$RC" -ne 0 ])"
check "lister crash: ZERO apt calls (partial list not installed)" "$(ok_if [ ! -s "$LOG" ])"
check "lister crash: message names the lister" "$(ok_if has 'chromium-missing-libs lister failed')"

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
