#!/usr/bin/env bash
#
# Self-contained publish-siblings.sh tests. A disposable git repo and local
# npm stub exercise publishing without contacting the registry or user config.
# Run: bash scripts/__tests__/publish-siblings.test.sh
# Exit status: 0 if all cases pass, 1 otherwise.

set -uo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
EXPECTED_CASES=11
PASS=0
FAIL=0
FAILED=()
TEST_ROOT=$(mktemp -d)
trap 'rm -rf "$TEST_ROOT"' EXIT

mkdir -p "$TEST_ROOT/bin"
cat > "$TEST_ROOT/bin/npm" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail

# Preserve argument boundaries in the log. Unknown commands fail locally;
# this stub never delegates to the real npm executable.
printf '%s' "$1" >> "$NPM_STATE/argv"
printf '\t%s' "${@:2}" >> "$NPM_STATE/argv"
printf '\n' >> "$NPM_STATE/argv"

case "$1" in
  whoami)
    echo test-publisher
    ;;
  view)
    [ "$3" = version ] || exit 90
    if [ "${NPM_REQUIRE_PREFER_ONLINE:-1}" = 1 ]; then
      case " $* " in *' --prefer-online '*) ;; *) exit 91 ;; esac
    fi
    pkg=${2%@*}
    version=${2##*@}
    [ "$version" = 1.2.3 ] || exit 92
    pending="$NPM_STATE/${pkg##*/}.pending"
    if [ -f "$pending" ]; then
      count=$(cat "$pending")
      count=$((count + 1))
      echo "$count" > "$pending"
      if [ "$count" -gt "${NPM_DELAY_POLLS:-0}" ]; then
        echo "$pkg" >> "$NPM_STATE/live"
        rm "$pending"
      fi
    fi
    grep -Fxq "$pkg" "$NPM_STATE/live" || exit 1
    echo "$version"
    ;;
  publish)
    case "${*:2}" in
      '-w @chroxy/protocol --access public') pkg=@chroxy/protocol ;;
      'packages/store-core/publish --access public') pkg=@chroxy/store-core ;;
      '-w @chroxy/server --access public') pkg=@chroxy/server ;;
      *) echo 'unexpected publish arguments' >&2; exit 93 ;;
    esac
    # Publishing a dependent before its sibling resolves must fail the case.
    case "$pkg" in
      @chroxy/store-core) grep -Fxq @chroxy/protocol "$NPM_STATE/live" || exit 94 ;;
      @chroxy/server) grep -Fxq @chroxy/store-core "$NPM_STATE/live" || exit 94 ;;
    esac
    if grep -Fxq "$pkg" "$NPM_STATE/live" || [ -e "$NPM_STATE/${pkg##*/}.pending" ]; then
      echo 'package already accepted' >&2
      exit 95
    fi
    if [ "$pkg" = "${NPM_DELAY_PACKAGE:-}" ]; then
      echo 0 > "$NPM_STATE/${pkg##*/}.pending"
    else
      echo "$pkg" >> "$NPM_STATE/live"
    fi
    ;;
  run)
    [ "$*" = 'run build:publish -w @chroxy/store-core' ] || exit 96
    ;;
  *) echo "unexpected npm command: $1" >&2; exit 97 ;;
esac
STUB

# Keep production's four-second interval but make polling tests instantaneous.
cat > "$TEST_ROOT/bin/sleep" <<'STUB'
#!/usr/bin/env bash
[ "$*" = 4 ] || exit 98
echo sleep >> "$NPM_STATE/sleeps"
STUB
chmod +x "$TEST_ROOT/bin/npm" "$TEST_ROOT/bin/sleep"

new_fixture() {
  CASE_DIR="$TEST_ROOT/case-$((PASS + FAIL + 1))"
  mkdir -p "$CASE_DIR/repo/scripts" "$CASE_DIR/repo/packages/server" "$CASE_DIR/state"
  cp "$REPO_ROOT/scripts/publish-siblings.sh" "$CASE_DIR/repo/scripts/" || exit 1
  printf '{"version":"1.2.3"}\n' > "$CASE_DIR/repo/packages/server/package.json"
  git init -q "$CASE_DIR/repo" || exit 1
  # The fixture is clean without making commits or staging files.
  printf '/scripts/\n/packages/\n' > "$CASE_DIR/repo/.git/info/exclude"
  : > "$CASE_DIR/state/live"
  : > "$CASE_DIR/state/argv"
  : > "$CASE_DIR/state/sleeps"
  DELAY_PACKAGE=''
  DELAY_POLLS=0
  WAIT_TRIES=5
}

run_script() {
  PATH="$TEST_ROOT/bin:$PATH" NPM_STATE="$CASE_DIR/state" \
    NPM_REQUIRE_PREFER_ONLINE=1 NPM_DELAY_PACKAGE="$DELAY_PACKAGE" \
    NPM_DELAY_POLLS="$DELAY_POLLS" CHROXY_PUBLISH_WAIT_TRIES="$WAIT_TRIES" \
    bash "$CASE_DIR/repo/scripts/publish-siblings.sh" --skip-verify "$@" \
    > "$CASE_DIR/output" 2>&1
  RUN_STATUS=$?
}

assert_status() {
  if [ "$RUN_STATUS" -ne "$1" ]; then
    echo "    expected exit $1, got $RUN_STATUS"
    cat "$CASE_DIR/output"
    return 1
  fi
}

assert_events() {
  local actual
  actual=$(awk -F '\t' '
    $1 == "publish" { print "publish " ($2 == "-w" ? $3 : $2) }
    $1 == "run" { print "build store-core" }
  ' "$CASE_DIR/state/argv")
  if [ "$actual" != "$1" ]; then
    printf '    expected build/publish events:\n%s\n    got:\n%s\n' "$1" "$actual"
    return 1
  fi
}

assert_online_views() {
  # Check the argv log as well as requiring the flag in the stub: a failed
  # precondition read must not silently classify an already-live package missing.
  awk -F '\t' '
    $1 == "view" {
      views++
      online = 0
      for (i = 2; i <= NF; i++) if ($i == "--prefer-online") online = 1
      if (!online) bad++
    }
    END { exit !(views >= 3 && bad == 0) }
  ' "$CASE_DIR/state/argv"
}

test_fresh() {
  run_script
  assert_status 0 || return 1
  assert_events 'publish @chroxy/protocol
build store-core
publish packages/store-core/publish
publish @chroxy/server' || return 1
  assert_online_views
}

test_protocol_live() {
  echo @chroxy/protocol > "$CASE_DIR/state/live"
  run_script
  assert_status 0 || return 1
  assert_events 'build store-core
publish packages/store-core/publish
publish @chroxy/server' || return 1
  grep -Fq 'skipping @chroxy/protocol@1.2.3 (already live)' "$CASE_DIR/output" || return 1
  assert_online_views
}

test_two_live() {
  printf '%s\n' @chroxy/protocol @chroxy/store-core > "$CASE_DIR/state/live"
  run_script
  assert_status 0 || return 1
  assert_events 'publish @chroxy/server' || return 1
  grep -Fq 'skipping @chroxy/store-core@1.2.3 (already live)' "$CASE_DIR/output" || return 1
  assert_online_views
}

test_all_live() {
  printf '%s\n' @chroxy/protocol @chroxy/store-core @chroxy/server > "$CASE_DIR/state/live"
  run_script
  assert_status 0 || return 1
  assert_events '' || return 1
  grep -Fq 'nothing to publish' "$CASE_DIR/output" || return 1
  assert_online_views
}

test_non_prefix() {
  local live
  # All four invalid subsets of the three packages must refuse any publish.
  for live in '@chroxy/server' '@chroxy/store-core' '@chroxy/protocol @chroxy/server' '@chroxy/store-core @chroxy/server'; do
    tr ' ' '\n' <<< "$live" > "$CASE_DIR/state/live"
    : > "$CASE_DIR/state/argv"
    run_script
    assert_status 1 || return 1
    assert_events '' || return 1
    grep -Fq 'not a prefix in dependency order' "$CASE_DIR/output" || return 1
    assert_online_views || return 1
  done
}

test_propagation() {
  local pkg
  for pkg in @chroxy/protocol @chroxy/store-core @chroxy/server; do
    : > "$CASE_DIR/state/live"
    : > "$CASE_DIR/state/argv"
    : > "$CASE_DIR/state/sleeps"
    DELAY_PACKAGE="$pkg"
    DELAY_POLLS=3
    test_fresh || return 1
    [ "$(wc -l < "$CASE_DIR/state/sleeps")" -eq 3 ] || return 1
    [ "$(awk -F '\t' -v spec="$pkg@1.2.3" '$1 == "view" && $2 == spec { n++ } END { print n }' "$CASE_DIR/state/argv")" -eq 5 ] || return 1
    grep -Fq 's)... — live' "$CASE_DIR/output" || return 1
    [ ! -e "$CASE_DIR/state/${pkg##*/}.pending" ] || return 1
  done
}

test_timeout() {
  DELAY_PACKAGE=@chroxy/protocol
  DELAY_POLLS=99
  WAIT_TRIES=2
  run_script
  assert_status 1 || return 1
  assert_events 'publish @chroxy/protocol' || return 1
  [ "$(cat "$CASE_DIR/state/protocol.pending")" -eq 2 ] || return 1
  [ "$(wc -l < "$CASE_DIR/state/sleeps")" -eq 2 ] || return 1
  grep -Fq 'within ~8 seconds (2 attempts)' "$CASE_DIR/output" || return 1
  grep -Fq 'Do NOT publish the next package' "$CASE_DIR/output" || return 1
  assert_online_views
}

test_dry_run() {
  echo @chroxy/protocol > "$CASE_DIR/state/live"
  run_script --dry-run
  assert_status 0 || return 1
  assert_events 'build store-core' || return 1
  grep -Fq '(dry-run) would skip @chroxy/protocol@1.2.3' "$CASE_DIR/output" || return 1
  grep -Fq '(dry-run) would run: npm publish packages/store-core/publish' "$CASE_DIR/output" || return 1
  grep -Fq '(dry-run) would run: npm publish -w @chroxy/server' "$CASE_DIR/output" || return 1
  [ ! -s "$CASE_DIR/state/sleeps" ] || return 1
  assert_online_views
}

test_default_budget() {
  # Omit the override to exercise the real 180-attempt default without waiting.
  DELAY_PACKAGE=@chroxy/server
  DELAY_POLLS=179
  unset CHROXY_PUBLISH_WAIT_TRIES
  PATH="$TEST_ROOT/bin:$PATH" NPM_STATE="$CASE_DIR/state" \
    NPM_REQUIRE_PREFER_ONLINE=1 NPM_DELAY_PACKAGE="$DELAY_PACKAGE" \
    NPM_DELAY_POLLS="$DELAY_POLLS" \
    bash "$CASE_DIR/repo/scripts/publish-siblings.sh" --skip-verify \
    > "$CASE_DIR/output" 2>&1
  RUN_STATUS=$?
  assert_status 0 || return 1
  [ "$(wc -l < "$CASE_DIR/state/sleeps")" -eq 179 ] || return 1
  grep -Fq 'up to 720 s' "$CASE_DIR/output" || return 1
  assert_online_views
}

test_invalid_budget() {
  local value
  for value in '' 0 -1 1.5 08 abc; do
    WAIT_TRIES="$value"
    run_script
    assert_status 1 || return 1
    assert_events '' || return 1
    grep -Fq 'CHROXY_PUBLISH_WAIT_TRIES must be a positive integer' "$CASE_DIR/output" || return 1
  done
}

test_resume_after_timeout() {
  test_timeout || return 1
  # Simulate the accepted package becoming live after the first run stops.
  echo @chroxy/protocol > "$CASE_DIR/state/live"
  rm "$CASE_DIR/state/protocol.pending"
  : > "$CASE_DIR/state/argv"
  test_protocol_live
}

run_test() {
  local name="$1"
  new_fixture
  if "$2"; then
    PASS=$((PASS + 1))
    echo "  PASS  $name"
  else
    FAIL=$((FAIL + 1))
    FAILED+=("$name")
    echo "  FAIL  $name"
    cat "$CASE_DIR/output"
  fi
}

run_test 'fresh publish follows dependency order' test_fresh
run_test 'resume skips live protocol' test_protocol_live
run_test 'resume skips live protocol and store-core' test_two_live
run_test 'all live exits successfully without publishing' test_all_live
run_test 'every non-prefix live pattern refuses publishing' test_non_prefix
run_test 'registry visibility after several polls permits the next publish' test_propagation
run_test 'timeout stops before publishing any dependent package' test_timeout
run_test 'dry-run reports skips and remaining publishes' test_dry_run
run_test 'default budget permits propagation on the 180th poll' test_default_budget
run_test 'invalid wait budgets fail before publishing' test_invalid_budget
run_test 'rerunning after a timeout resumes from the live prefix' test_resume_after_timeout

echo
echo "Results: $PASS passed, $FAIL failed"
if [ "$((PASS + FAIL))" -ne "$EXPECTED_CASES" ]; then
  echo "HARNESS BROKEN: ran $((PASS + FAIL)) cases, expected $EXPECTED_CASES — a case stopped executing"
  exit 1
fi
if [ "$FAIL" -gt 0 ]; then
  printf '  - %s\n' "${FAILED[@]}"
  exit 1
fi
