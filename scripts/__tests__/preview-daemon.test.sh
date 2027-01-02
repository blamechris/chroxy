#!/usr/bin/env bash
#
# preview-daemon.test.sh — harness for scripts/preview-daemon.sh (#8305).
#
# The script is exercised against a STUB daemon (a tiny node server injected via
# PREVIEW_DAEMON_CLI) so no real daemon, build or network is needed. The stub
# answers /health, logs the same `Config/state root:` line the real daemon logs,
# and dumps the environment it was given so the allowlist can be asserted. Every
# case runs against a throwaway HOME; nothing here touches ~/.chroxy, the
# keychain or port 8765.
#
# What is proven (mutation-checked in the PR, see docs/false-safety-guards.md):
#   - start's three assertions each fail closed (log names $SMOKE/config, port
#     is not a reserved one, the listener PID equals the launched PID)
#   - caller-exported CHROXY_DISCORD_WEBHOOK_URL / API_TOKEN / PORT never reach
#     the daemon, and the daemon sees EXACTLY the allowlisted variables
#   - stop refuses (non-zero, kills nothing) when the recorded PID's command
#     line lacks $SMOKE
#   - clean removes $SMOKE and refuses a directory it did not create
#   - --expect-head refuses a mismatching head before creating anything
#   - --config-patch merges into the scratch config (0600 kept), refuses every
#     non-allowlisted key / invalid JSON / non-object before creating anything; and
#     --stub-provider registers the keyless smoke-stub provider (#9189)
#   - --stub-acp (#9345) registers only the repo's scripted ACP agent (absolute node +
#     fixture paths, no env), refuses a missing fixture, and a patch still cannot
#     set providers.acp
#   - sweep (#8742) reaps by AGE (and cleans a dead daemon); a gone/reused launcher
#     is report-only unless --force past PREVIEW_DAEMON_FORCE_MIN_AGE; a PID now
#     owned by another process is never signalled (its stale dir is just removed);
#     symlinks/legacy launchers are never touched; --dry-run changes nothing
#   - smoke-test.mjs accepts the script's preview.json (the override half of #8225)
#
# Run from anywhere:  bash scripts/__tests__/preview-daemon.test.sh
# Exit status: 0 if all cases pass, 1 otherwise.

set -uo pipefail
umask 077

# shellcheck disable=SC1007 # deliberate CDPATH= reset for this one command
REPO_ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd -P)"
PD="$REPO_ROOT/scripts/preview-daemon.sh"

# Every case below must run. Without this, a harness whose cases stop executing
# prints "passed: 0  failed: 0" and exits 0 — "all cases passed" and "no case
# executed" are the same observable outcome (#7653). Asserted EQUAL, not -ge.
EXPECTED_CASES=372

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
# ok <name> <detail-on-failure> -- <command...>: pass iff the command succeeds.
ok() {
  local name="$1" detail="$2"; shift 3
  if "$@" >/dev/null 2>&1; then pass "$name"; else fail "$name" "$detail"; fi
}

echo "preview-daemon.sh (#8305)"

# Preconditions fail LOUDLY: a missing tool must not turn into skipped cases.
for tool in lsof curl node git ps; do
  command -v "$tool" >/dev/null 2>&1 || { echo "HARNESS BROKEN: required tool missing: $tool" >&2; exit 1; }
done

WORK="$(mktemp -d)"
WORK="$(cd "$WORK" && pwd -P)"
HOME_T="$WORK/home"
mkdir -p "$HOME_T" "$WORK/stubs" "$WORK/hooks"
# A hostile caller git config: a failing pre-commit hook, forced signing with a
# bogus key, and a template dir. The fixture commit must be immune to all three.
printf '#!/bin/sh\ntouch "%s/hook-fired"\nexit 1\n' "$WORK" >"$WORK/hooks/pre-commit"
chmod +x "$WORK/hooks/pre-commit"
printf '[core]\n\thooksPath = %s/hooks\n[commit]\n\tgpgsign = true\n[user]\n\tsigningkey = BOGUSKEY\n' "$WORK" >"$HOME_T/.gitconfig"
DECOY_PID=''
LISTENER_PID=''
SPAWNED=()
# Drop a pid from SPAWNED once it has been waited on: the pid is free for reuse from then on, and the
# EXIT sweep must not kill whatever process holds it next (#9463). Bash 3.2 + set -u safe.
untrack() {
  local keep=() sp
  for sp in ${SPAWNED[@]+"${SPAWNED[@]}"}; do [ "$sp" = "$1" ] || keep+=("$sp"); done
  SPAWNED=(${keep[@]+"${keep[@]}"})
}
# Independent append-only harness ledger, outside every mutable preview. Stubs
# self-register BEFORE reading config; helpers register immediately after spawn.
# Registration precedes any stub work. Cleanup closes registration, then renames
# the workspace before its final ledger read: late arrivals cannot start serving
# or append after that stable snapshot (their original paths no longer exist).
cat >"$WORK/stubs/register.js" <<'JS'
const fs = require('fs'), path = require('path'), { spawnSync } = require('child_process')
module.exports = (pid = process.pid) => {
  const tracker = path.resolve(__dirname, '../stub-pids')
  const started = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim().replace(/ +/g, ' ')
  if (!started) {
    if (pid === process.pid) throw Error('cannot track stub identity')
    return
  }
  fs.appendFileSync(tracker, JSON.stringify({ pid, started }) + '\n', { mode: 0o600 })
  if (fs.existsSync(path.resolve(__dirname, '../.closing')) || !fs.existsSync(tracker)) process.exit(75)
}
JS
track_pid() { node -e 'require(process.argv[1])(Number(process.argv[2]))' "$WORK/stubs/register.js" "$1"; }

# Call only as a background job: register the wrapper PID before exec preserves
# that PID/start time for the actual helper. Closing registration aborts exec.
tracked_helper() {
  exec bash -c '
    register="$1"; shift
    node -e "require(process.argv[1])(Number(process.argv[2]))" "$register" "$$" || exit $?
    exec "$@"
  ' _ "$WORK/stubs/register.js" "$@"
}

terminate_tracked() {
  node -e '
    const fs=require("fs"), {spawnSync}=require("child_process"), f=process.argv[1]
    const records=fs.existsSync(f)?fs.readFileSync(f,"utf8").trim().split("\n").filter(Boolean).map(JSON.parse):[]
    const same=r=>{
      const start=spawnSync("ps",["-o","lstart=","-p",String(r.pid)],{encoding:"utf8"}).stdout.trim().replace(/ +/g," ")
      const state=spawnSync("ps",["-o","stat=","-p",String(r.pid)],{encoding:"utf8"}).stdout.trim()
      return start===r.started && !state.startsWith("Z")
    }
    const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms))
    ;(async()=>{
      for(const r of records)if(same(r)){try{process.kill(r.pid,"SIGTERM")}catch(e){if(e.code!=="ESRCH")throw e}}
      for(let i=0;i<50 && records.some(same);i++)await sleep(100)
      const left=records.filter(same)
      if(left.length){console.error("tracked processes survived; preserving workspace: "+JSON.stringify(left));process.exitCode=1}
    })().catch(e=>{console.error(e);process.exitCode=1})
  ' "$WORK/stub-pids"
}
cleanup() {
  # Never depend on preview.json: tests deliberately corrupt it while live.
  # Preserve all recovery metadata if an identity-verified process survives.
  : >"$WORK/.closing"
  terminate_tracked || return 1
  # Atomic rename freezes the ledger namespace before the final read. A stub
  # registering late either appears in that read or fails before doing any work.
  local retired="$WORK.retired"
  mv -- "$WORK" "$retired" || return 1
  WORK="$retired"
  terminate_tracked || return 1
  rm -rf "$WORK"
}
trap cleanup EXIT
# A killed run (a cancelled job sends TERM, a terminal INT/HUP) must reach the EXIT trap
# above; the shell's default for these does not promise to (#9463).
trap 'exit 143' TERM
trap 'exit 130' INT
trap 'exit 129' HUP

# The probe accompanies the injected entry point, just as it does in a bundle.
cp "$REPO_ROOT/packages/server/src/state-keeper.js" "$WORK/stubs/state-keeper.js"

copy_runtime_driver() {
  local target="$1/packages/server/src"
  mkdir -p "$target/utils"
  cp "$REPO_ROOT/packages/server/src/runtime-preflight.js" "$REPO_ROOT/packages/server/src/node-runtime-range.js" "$target/"
  cp "$REPO_ROOT/packages/server/src/utils/is-entry-point.js" "$target/utils/"
  printf '%s\n' '{"type":"module"}' >"$1/packages/server/package.json"
}

# --- the stub daemon -------------------------------------------------------
make_stub() { # <mode> -> path
  local mode="$1" f="$WORK/stubs/stub-$1.js"
  cat >"$f" <<'JS'
const fs = require('fs'), http = require('http'), path = require('path')
const { spawn } = require('child_process')
require('./register.js')()
const MODE = '__MODE__'
const isChild = process.argv.includes('--child')
const cfg = JSON.parse(fs.readFileSync(process.argv[process.argv.indexOf('-c') + 1], 'utf8'))
const dir = process.env.CHROXY_CONFIG_DIR
if (cfg.port === 8765) { console.error('stub: refusing to bind 8765'); process.exit(9) }
if (['rewrite-on-stop', 'invalid-state-on-stop', 'history-on-stop', 'archive-on-stop', 'replace-on-stop', 'symlink-on-stop'].includes(MODE)) {
  process.on('SIGTERM', () => {
    const smoke = path.dirname(dir)
    if (MODE === 'rewrite-on-stop') {
      cfg.noAuth = true
      fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(cfg))
    } else if (MODE === 'invalid-state-on-stop') {
      for (const name of ['session-state.json', 'session-state.json.bak'])
        fs.writeFileSync(path.join(dir, name), JSON.stringify({sessions:[{cwd:'/outside',permissionMode:'auto'}]}))
    } else if (MODE === 'history-on-stop') {
      const state = { version: 1, sessions: [{ cwd: cfg.cwd, provider: 'claude-sdk', permissionMode: 'approve',
        history: [{ type: 'message', content: 'Saved at SIGTERM' }] }] }
      for (const name of ['session-state.json', 'session-state.json.bak'])
        fs.writeFileSync(path.join(dir, name), JSON.stringify(state))
    } else if (MODE === 'archive-on-stop') {
      const { gunzipSync, gzipSync } = require('zlib')
      const file = path.join(dir, 'archive', fs.readdirSync(path.join(dir, 'archive')).find(n => n.endsWith('.json.gz')))
      const record = JSON.parse(gunzipSync(fs.readFileSync(file)))
      record.saved.name = 'Saved at SIGTERM'
      fs.writeFileSync(file, gzipSync(JSON.stringify(record)))
    } else if (MODE === 'replace-on-stop') {
      fs.renameSync(smoke, smoke + '.held')
      fs.cpSync(smoke + '.held', smoke, { recursive: true, verbatimSymlinks: true })
    } else fs.symlinkSync('/nonexistent-preview-target', path.join(smoke, 'home/escape'))
    process.exit(0)
  })
}
const serve = () => http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"status":"ok"}')
}).listen(cfg.port, cfg.host)
if (isChild) {
  const parent = Number(process.argv[process.argv.indexOf('--child') + 1])
  setInterval(() => { try { process.kill(parent, 0) } catch { process.exit(0) } }, 200)
  serve()
} else {
  console.log('Config/state root: ' + (MODE === 'wrongroot' ? '/somewhere/else' : dir) + ' (from CHROXY_CONFIG_DIR)')
  fs.writeFileSync(path.join(dir, 'stub-env.json'), JSON.stringify(process.env))
  fs.writeFileSync(path.join(dir, 'stub-argv.json'), JSON.stringify(process.argv))
  if (MODE === 'real-sessions') import('__SESSION_HELPER__').then(m => m.serveSessions(cfg, require('./register.js'))).catch(e => { console.error(e); process.exit(1) })
  else if (MODE === 'nohealth') setInterval(() => {}, 1000)
  else if (MODE === 'childlistener') {
    spawn(process.execPath, [__filename, '-c', process.argv[process.argv.indexOf('-c') + 1], '--child', String(process.pid)],
      { stdio: 'ignore', detached: true }).unref()
    setInterval(() => {}, 1000)
  } else serve()
}
JS
  sed -i.bak "s/__MODE__/$mode/; s|__SESSION_HELPER__|$REPO_ROOT/scripts/__tests__/preview-session-fixture.mjs|" "$f" && rm -f "$f.bak"
  echo "$f"
}
STUB_OK="$(make_stub ok)"
STUB_WRONGROOT="$(make_stub wrongroot)"
STUB_CHILD="$(make_stub childlistener)"
STUB_NOHEALTH="$(make_stub nohealth)"

# Run the script the way a hostile shell would: production-looking secrets
# exported in the caller's environment.
pd() {
  env HOME="$HOME_T" \
    CHROXY_DISCORD_WEBHOOK_URL="https://discord.invalid/api/webhooks/leak-canary" \
    API_TOKEN="leak-canary-token" \
    PORT="1" \
    PREVIEW_DAEMON_SKIP_BUILD=1 \
    PREVIEW_DAEMON_CLI="${CLI:-$STUB_OK}" \
    PREVIEW_DAEMON_HEALTH_TIMEOUT="${HEALTH_TIMEOUT:-20}" \
    bash "$PD" "$@"
}
json() { node -e 'const v=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"))[process.argv[2]];process.stdout.write(String(v))' "$1" "$2"; }
count_smoke_dirs() { find "$HOME_T/chroxy-previews" -maxdepth 1 -name 'chroxy-smoke.*' 2>/dev/null | wc -l | tr -d ' '; }

# Harmless caller path spellings normalize for start; the smoke argument and
# PREVIEW_DAEMON_DIR on identity-sensitive commands remain strict.
for suffix in / // /./; do
  PREVIEW_DAEMON_PARENT="$HOME_T/chroxy-previews$suffix" pd start >"$WORK/paths.out" 2>"$WORK/paths.err"; RC=$?
  PATH_SMOKE="$(sed -n 's/^SMOKE=//p' "$WORK/paths.out")"
  [ "$RC" -eq 0 ] && [ "$(dirname "$PATH_SMOKE")" = "$HOME_T/chroxy-previews" ] \
    && pass "start normalizes parent suffix $suffix" || fail "start normalizes parent suffix $suffix" "rc=$RC $(cat "$WORK/paths.err")"
  [ -z "$PATH_SMOKE" ] || pd clean "$PATH_SMOKE" >/dev/null 2>&1
  env HOME="$HOME_T$suffix" PREVIEW_DAEMON_SKIP_BUILD=1 PREVIEW_DAEMON_CLI="$STUB_OK" bash "$PD" start >"$WORK/paths.out" 2>"$WORK/paths.err"; RC=$?
  PATH_SMOKE="$(sed -n 's/^SMOKE=//p' "$WORK/paths.out")"
  [ "$RC" -eq 0 ] && [ "$(dirname "$PATH_SMOKE")" = "$HOME_T/chroxy-previews" ] \
    && pass "start normalizes HOME suffix $suffix" || fail "start normalizes HOME suffix $suffix" "rc=$RC $(cat "$WORK/paths.err")"
  [ -z "$PATH_SMOKE" ] || pd clean "$PATH_SMOKE" >/dev/null 2>&1
done
PREVIEW_DAEMON_DIR="$HOME_T//./" pd start >"$WORK/paths.out" 2>"$WORK/paths.err"; RC=$?
PATH_SMOKE="$(sed -n 's/^SMOKE=//p' "$WORK/paths.out")"
[ "$RC" -eq 0 ] && pass "start ignores harmless unused PREVIEW_DAEMON_DIR spelling" || fail "start ignores harmless unused PREVIEW_DAEMON_DIR spelling" "rc=$RC"
[ -z "$PATH_SMOKE" ] || pd clean "$PATH_SMOKE" >/dev/null 2>&1
PREVIEW_DAEMON_DIR="$HOME_T//./" pd sweep >"$WORK/paths.out" 2>"$WORK/paths.err"; RC=$?
[ "$RC" -eq 0 ] && pass "sweep ignores harmless unused PREVIEW_DAEMON_DIR spelling" || fail "sweep ignores harmless unused PREVIEW_DAEMON_DIR spelling" "rc=$RC"
for variable in HOME PREVIEW_DAEMON_PARENT PREVIEW_DAEMON_DIR; do
  for operation in start sweep; do
    env HOME="$HOME_T" "$variable=$HOME_T"$'\n' PREVIEW_DAEMON_SKIP_BUILD=1 PREVIEW_DAEMON_CLI="$STUB_OK" bash "$PD" "$operation" >"$WORK/paths.out" 2>"$WORK/paths.err"; RC=$?
    [ "$RC" -eq 2 ] && grep -q 'control characters' "$WORK/paths.err" \
      && pass "$operation refuses control characters in $variable" || fail "$operation refuses control characters in $variable" "rc=$RC"
  done
done
# Stub npm records its actual mask and creates representative build output.
# No real build or provider CLI runs; the daemon remains the same tracked stub.
BUILD_NODE="$(PATH="/opt/homebrew/opt/node@22/bin:$PATH" command -v node)"
mkdir "$WORK/build-bin"
ln -s "$BUILD_NODE" "$WORK/build-bin/node"
cat >"$WORK/build-bin/npm" <<SH
#!/usr/bin/env bash
umask >>"$WORK/build-masks"
mkdir -p "$WORK/build-output"
echo built >"$WORK/build-output/dist.js"
SH
chmod +x "$WORK/build-bin/npm"
( umask 022; env HOME="$HOME_T" PREVIEW_DAEMON_NODE_DIR="$WORK/build-bin" PREVIEW_DAEMON_CLI="$STUB_OK" bash "$PD" start ) >"$WORK/build-start.out" 2>"$WORK/build-start.err"; RC=$?
BUILD_SMOKE="$(sed -n 's/^SMOKE=//p' "$WORK/build-start.out")"
if [ "$RC" -eq 0 ] && node -e '
  const fs=require("fs"),w=process.argv[1],m=fs.readFileSync(w+"/build-masks","utf8").trim().split(/\s+/)
  if(m.length!==2||m.some(v=>parseInt(v,8)!==0o22)||(fs.statSync(w+"/build-output/dist.js").mode&511)!==420)process.exit(1)' "$WORK"; then
  pass "protocol and dashboard builds inherit the caller umask and produce 0644 output"
else fail "protocol and dashboard builds inherit the caller umask and produce 0644 output" "rc=$RC $(cat "$WORK/build-start.err")"; fi
ok "preview and registry retain private modes with a public build umask" "unsafe preview modes" -- node -e '
  const fs=require("fs"),s=process.argv[1]
  for(const [f,m] of [[s,448],[s+"/config",448],[s+"/config/config.json",384],[require("path").dirname(s)+"/.preview-registry",448]])if((fs.statSync(f).mode&511)!==m)process.exit(1)' "$BUILD_SMOKE"
[ -z "$BUILD_SMOKE" ] || PREVIEW_DAEMON_NODE_DIR="$WORK/build-bin" pd clean "$BUILD_SMOKE" >/dev/null 2>&1
for recipe in .claude/commands/smoke-test.md .claude/skills/smoke-test/SKILL.md docs/setup-and-smoke-test.md; do
  ok "$recipe explains restart and rereading the URL" "missing restart recipe" -- node -e '
    const s=require("fs").readFileSync(process.argv[1],"utf8")
    if(!s.includes("scripts/preview-daemon.sh stop <dir>")||!s.includes("scripts/preview-daemon.sh restart <dir>")||!s.includes("preview.json")||!s.includes("URL=")||!s.includes("recreated with `start`"))process.exit(1)' "$REPO_ROOT/$recipe"
done
ok "header explains used-tree and home content validation limits" "missing restart limits" -- node -e '
  const s=require("fs").readFileSync(process.argv[1],"utf8").split("set -uo pipefail")[0]
  if(!s.includes("symlinks/sockets/hard links")||!s.includes("permission-checked, not content-checked")||!s.includes("beyond config and session state"))process.exit(1)' "$PD"
# =========================================================================
# 1. start (happy path)
# =========================================================================
OUT="$(pd start 2>"$WORK/start.err")"; RC=$?
[ "$RC" -eq 0 ] && pass "start exits 0" || fail "start exits 0" "rc=$RC; $(cat "$WORK/start.err")"
SMOKE="$(printf '%s\n' "$OUT" | sed -n 's/^SMOKE=//p')"
URL="$(printf '%s\n' "$OUT" | sed -n 's/^URL=//p')"
HEAD_SHA="$(git -C "$REPO_ROOT" rev-parse HEAD)"
ok "start prints SMOKE= under \$HOME/chroxy-previews/chroxy-smoke.*" "SMOKE='$SMOKE'" -- \
  bash -c '[[ "$1" == "$2"/chroxy-previews/chroxy-smoke.* ]] && [ -d "$1" ]' _ "$SMOKE" "$HOME_T"
ok "start prints URL= on 127.0.0.1" "URL='$URL'" -- bash -c '[[ "$1" =~ ^http://127\.0\.0\.1:[0-9]+$ ]]' _ "$URL"
ok "start prints HEAD= equal to the repo head" "$OUT" -- bash -c 'grep -qx "HEAD=$2" <<<"$1"' _ "$OUT" "$HEAD_SHA"

# preview.json
PJ="$SMOKE/preview.json"
PID="$(json "$PJ" pid)"; PORT_N="$(json "$PJ" port)"
ok "preview.json records pid, port, configDir, fixture, head" "$(cat "$PJ" 2>&1)" -- \
  node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));for(const k of ["pid","port","configDir","fixture","head"])if(r[k]===undefined)process.exit(1)' "$PJ"
[ "$(json "$PJ" configDir)" = "$SMOKE/config" ] && pass "preview.json configDir is \$SMOKE/config" || fail "preview.json configDir is \$SMOKE/config" "$(json "$PJ" configDir)"
[ "$(json "$PJ" head)" = "$HEAD_SHA" ] && pass "preview.json head is the repo head" || fail "preview.json head is the repo head"
[ "$(json "$PJ" fixture)" = "$SMOKE/fixture" ] && pass "preview.json fixture is \$SMOKE/fixture" || fail "preview.json fixture is \$SMOKE/fixture"

# config.json
CFG="$SMOKE/config/config.json"
# Not stat(1): BSD `stat -f %Lp` and GNU `stat -f` (filesystem status) diverge, and
# on Linux the GNU form succeeds with the wrong text, so a `||` fallback never runs.
MODE_BITS="$(node -e 'process.stdout.write((require("fs").statSync(process.argv[1]).mode & 0o777).toString(8))' "$CFG")"
[ "$MODE_BITS" = "600" ] && pass "config.json is chmod 600" || fail "config.json is chmod 600" "mode=$MODE_BITS"
ok "config.json: loopback host, tunnel none, CI watch off, no provider" "$(cat "$CFG")" -- \
  node -e 'const c=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));if(c.host!=="127.0.0.1"||c.tunnel!=="none"||c.sessionCi.watch!==false||c.controlRoomRunnerIncludeGithub!==false||"provider" in c)process.exit(1)' "$CFG"
ok "config.json: cwd and workspaceRoots are the fixture" "$(cat "$CFG")" -- \
  node -e 'const c=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const f=process.argv[2];if(c.cwd!==f||JSON.stringify(c.workspaceRoots)!==JSON.stringify([f]))process.exit(1)' "$CFG" "$SMOKE/fixture"
ok "config.json: random apiToken of at least 32 chars, not the caller's API_TOKEN" "token check" -- \
  node -e 'const c=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));if(typeof c.apiToken!=="string"||c.apiToken.length<32||c.apiToken==="leak-canary-token")process.exit(1)' "$CFG"
ok "config.json: port is the recorded port and not reserved" "port=$PORT_N" -- \
  bash -c '[ "$(node -e "process.stdout.write(String(JSON.parse(require(\"fs\").readFileSync(process.argv[1],\"utf8\")).port))" "$1")" = "$2" ] && case "$2" in 8765|3131|8080|3000) exit 1;; esac' _ "$CFG" "$PORT_N"

# fixture repo
ok "fixture is a git repo with exactly one commit" "$(git -C "$SMOKE/fixture" log --oneline 2>&1)" -- \
  bash -c '[ "$(git -C "$1" rev-list --count HEAD)" = 1 ] && [ -f "$1/README.md" ]' _ "$SMOKE/fixture"

# The three start assertions, observed independently of the script.
ok "log names Config/state root: \$SMOKE/config" "$(cat "$SMOKE/daemon.log")" -- grep -qF "Config/state root: $SMOKE/config" "$SMOKE/daemon.log"
[ "$PORT_N" != 8765 ] && pass "port is not 8765" || fail "port is not 8765"
LP="$(lsof -nP -iTCP:"$PORT_N" -sTCP:LISTEN -t 2>/dev/null | head -1)"
[ -n "$PID" ] && [ "$LP" = "$PID" ] && pass "lsof listener PID equals the launched PID" || fail "lsof listener PID equals the launched PID" "listener=$LP pid=$PID"
ok "/health answers on the printed URL" "$URL" -- curl -fsS --max-time 3 "$URL/health"

# Environment: nothing the caller exported reaches the daemon.
ENVJ="$SMOKE/config/stub-env.json"
ENV_KEYS="$(node -e 'process.stdout.write(Object.keys(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"))).sort().join(" "))' "$ENVJ")"
ok "caller's CHROXY_DISCORD_WEBHOOK_URL / API_TOKEN / PORT do not reach the daemon" "daemon env keys: $ENV_KEYS" -- \
  node -e 'const e=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));for(const k of ["CHROXY_DISCORD_WEBHOOK_URL","API_TOKEN","PORT"])if(k in e)process.exit(1);if(JSON.stringify(e).includes("leak-canary"))process.exit(1)' "$ENVJ"
# The OS/`env` itself may add PWD/SHLVL/_ and, on macOS, __CF_USER_TEXT_ENCODING at exec; the allowlist is checked as a subset-and-superset of the eight names.
WANT="CHROXY_CONFIG_DIR CHROXY_CRED_DISABLE_KEYCHAIN CHROXY_DISABLE_KEYCHAIN HOME LANG PATH TERM TMPDIR USER"
# The ONLY name tolerated beyond the allowlist is __CF_USER_TEXT_ENCODING, which
# the macOS kernel/libc injects into every exec (env -i or not). Its VALUE is
# asserted below, so a secret smuggled under that name would still fail.
GOT="$(printf '%s\n' $ENV_KEYS | grep -vxE '__CF_USER_TEXT_ENCODING' | tr '\n' ' ' | sed 's/ $//')"
[ "$GOT" = "$WANT" ] && pass "the daemon sees exactly the allowlisted variables" || fail "the daemon sees exactly the allowlisted variables" "got:  $GOT
         want: $WANT"
ok "keychain is disabled in both layers" "$(cat "$ENVJ")" -- \
  node -e 'const e=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));if(e.CHROXY_DISABLE_KEYCHAIN!=="1"||e.CHROXY_CRED_DISABLE_KEYCHAIN!=="1")process.exit(1)' "$ENVJ"
ok "CHROXY_CONFIG_DIR is \$SMOKE/config and HOME is a fixture dir under \$SMOKE" "$(cat "$ENVJ")" -- \
  node -e 'const e=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const s=process.argv[2];if(e.CHROXY_CONFIG_DIR!==s+"/config"||!e.HOME.startsWith(s+"/")||!e.TMPDIR.startsWith(s+"/"))process.exit(1)' "$ENVJ" "$SMOKE"
ok "__CF_USER_TEXT_ENCODING, if present, carries only the macOS encoding triple" "value leaked" -- \
  node -e 'const e=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).__CF_USER_TEXT_ENCODING;if(e!==undefined&&!/^0x[0-9A-Fa-f]+:(0x)?[0-9A-Fa-f]+:(0x)?[0-9A-Fa-f]+$/.test(e))process.exit(1)' "$ENVJ"
ok "PATH is exactly the node-only dir plus the system dirs" "$(node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).PATH)' "$ENVJ")" -- \
  node -e 'const e=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));if(e.PATH!==process.argv[2]+"/bin:/usr/bin:/bin:/usr/sbin:/sbin")process.exit(1)' "$ENVJ" "$SMOKE"
ok "the node-only dir holds node (v22) and nothing but node/npm/npx" "$(ls "$SMOKE/bin")" -- \
  bash -c '[[ "$("$1/bin/node" -v)" == v22.* ]] && [ -z "$(ls "$1/bin" | grep -vxE "node|npm|npx")" ]' _ "$SMOKE"
ok "the stub daemon refuses to bind 8765 itself" "stub did not refuse" -- \
  bash -c 'printf "{\"port\":8765,\"host\":\"127.0.0.1\"}" >"$2/c8765.json"; node "$1" -c "$2/c8765.json"; [ $? -eq 9 ]' _ "$STUB_OK" "$WORK"
ok "the picked port is below both ephemeral ranges (20000-31999)" "port=$PORT_N" -- \
  bash -c '[ "$1" -ge 20000 ] && [ "$1" -le 31999 ]' _ "$PORT_N"
[ ! -e "$WORK/hook-fired" ] && pass "the caller's git hooks never fire for the fixture commit" || fail "the caller's git hooks never fire for the fixture commit" "pre-commit hook ran"
ok "the fixture commit ignores the caller's signing config (author is the fixture identity)" "$(git -C "$SMOKE/fixture" log -1 --format='%an <%ae> %G?' 2>&1)" -- \
  bash -c '[ "$(git -C "$1" log -1 --format="%an <%ae>")" = "preview <preview@localhost>" ]' _ "$SMOKE/fixture"
ok "daemon argv carries the isolation flags" "$(cat "$SMOKE/config/stub-argv.json")" -- \
  node -e 'const a=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).join(" ");for(const f of ["--tunnel none","--skip-checks","--no-supervisor","--host 127.0.0.1","-c "+process.argv[2]+"/config/config.json"])if(!a.includes(f))process.exit(1)' "$SMOKE/config/stub-argv.json" "$SMOKE"

# =========================================================================
# 2. url / status / smoke-test hand-off
# =========================================================================
[ "$(pd url "$SMOKE" 2>/dev/null)" = "$URL" ] && pass "url prints the same origin start printed" || fail "url prints the same origin start printed"
pd status "$SMOKE" >"$WORK/status.out" 2>&1; RC=$?
[ "$RC" -eq 0 ] && pass "status exits 0 for a healthy daemon" || fail "status exits 0 for a healthy daemon" "rc=$RC $(cat "$WORK/status.out")"
ok "status output never contains the token" "token leaked into status" -- \
  bash -c '! grep -qF "$(node -e "process.stdout.write(JSON.parse(require(\"fs\").readFileSync(process.argv[1],\"utf8\")).apiToken)" "$1")" "$2"' _ "$CFG" "$WORK/status.out"
# smoke-test.mjs --preview takes the script's record (closes the override half of #8225).
DRY="$(env HOME="$HOME_T" node "$REPO_ROOT/packages/server/tests/smoke-test.mjs" --dry-run --preview "$PJ" 2>&1)"; RC=$?
[ "$RC" -eq 0 ] && grep -qF "would target $URL" <<<"$DRY" \
  && pass "smoke-test.mjs --preview accepts the script's preview.json (URL and token)" \
  || fail "smoke-test.mjs --preview accepts the script's preview.json (URL and token)" "rc=$RC $DRY"
TOKEN_LEN="$(node -e 'process.stdout.write(String(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).apiToken.length))' "$CFG")"
grep -qF "token $TOKEN_LEN chars" <<<"$DRY" && pass "smoke-test.mjs read the token from the scratch config" || fail "smoke-test.mjs read the token from the scratch config" "$DRY"

# =========================================================================
# 3. stop
# =========================================================================
# 3a. PID guard: point the record at a process whose command line lacks $SMOKE.
tracked_helper sleep 300 & DECOY_PID=$!
track_pid "$DECOY_PID"
cp "$PJ" "$WORK/preview.json.bak"
node -e 'const f=process.argv[1],r=JSON.parse(require("fs").readFileSync(f,"utf8"));r.pid=Number(process.argv[2]);require("fs").writeFileSync(f,JSON.stringify(r))' "$PJ" "$DECOY_PID"
pd stop "$SMOKE" >"$WORK/stop.out" 2>&1; RC=$?
[ "$RC" -eq 4 ] && pass "stop exits non-zero (4) when the recorded PID's command lacks \$SMOKE" || fail "stop exits non-zero (4) when the recorded PID's command lacks \$SMOKE" "rc=$RC $(cat "$WORK/stop.out")"
kill -0 "$DECOY_PID" 2>/dev/null && pass "stop killed nothing when it refused (decoy still alive)" || fail "stop killed nothing when it refused (decoy still alive)"
kill -0 "$PID" 2>/dev/null && pass "the real daemon is untouched by a refused stop" || fail "the real daemon is untouched by a refused stop"
# A decoy whose command line merely MENTIONS $SMOKE/ is still not ours.
node -e 'require(process.argv[1])();setTimeout(() => {}, 300000)' "$WORK/stubs/register.js" "$SMOKE/config/config.json" & MENTION_PID=$!
track_pid "$MENTION_PID"
node -e 'const f=process.argv[1],r=JSON.parse(require("fs").readFileSync(f,"utf8"));r.pid=Number(process.argv[2]);require("fs").writeFileSync(f,JSON.stringify(r))' "$PJ" "$MENTION_PID"
pd stop "$SMOKE" >/dev/null 2>&1; RC=$?
[ "$RC" -eq 4 ] && kill -0 "$MENTION_PID" 2>/dev/null && pass "stop refuses a PID whose command line only mentions \$SMOKE (exact shape required)" || fail "stop refuses a PID whose command line only mentions \$SMOKE (exact shape required)" "rc=$RC"
SPAWNED+=("$MENTION_PID")
kill "$MENTION_PID" 2>/dev/null; wait "$MENTION_PID" 2>/dev/null; untrack "$MENTION_PID"
node -e 'const f=process.argv[1],r=JSON.parse(require("fs").readFileSync(f,"utf8"));r.pid=Number(process.argv[2]);require("fs").writeFileSync(f,JSON.stringify(r))' "$PJ" "$DECOY_PID"
pd clean "$SMOKE" >/dev/null 2>&1; RC=$?
[ "$RC" -ne 0 ] && [ -d "$SMOKE" ] && pass "clean also refuses and leaves \$SMOKE in place on a PID mismatch" || fail "clean also refuses and leaves \$SMOKE in place on a PID mismatch" "rc=$RC"
kill "$DECOY_PID" 2>/dev/null; wait "$DECOY_PID" 2>/dev/null; DECOY_PID=''
cp "$WORK/preview.json.bak" "$PJ"

# 3b. stop success
pd stop "$SMOKE" >"$WORK/stop.out" 2>&1; RC=$?
[ "$RC" -eq 0 ] && pass "stop exits 0 for a daemon whose command line contains \$SMOKE" || fail "stop exits 0 for a daemon whose command line contains \$SMOKE" "rc=$RC $(cat "$WORK/stop.out")"
kill -0 "$PID" 2>/dev/null && fail "stop ended the daemon process" "pid $PID still alive" || pass "stop ended the daemon process"
[ -z "$(lsof -nP -iTCP:"$PORT_N" -sTCP:LISTEN -t 2>/dev/null)" ] && pass "the port is free after stop" || fail "the port is free after stop"
pd status "$SMOKE" >/dev/null 2>&1; RC=$?
[ "$RC" -ne 0 ] && pass "status exits non-zero once stopped" || fail "status exits non-zero once stopped"
pd stop "$SMOKE" >/dev/null 2>&1; RC=$?
[ "$RC" -eq 0 ] && pass "stop is idempotent on an already-stopped daemon" || fail "stop is idempotent on an already-stopped daemon" "rc=$RC"

# =========================================================================
# 3c. restart on the SAME script-created home (#9758)
# =========================================================================
echo saved >"$SMOKE/config/saved-state.json"
echo note >"$SMOKE/home/restore-note"
cp "$CFG" "$WORK/restart-config.bak"
OUT="$(PREVIEW_DAEMON_LAUNCHER_PID=$$ pd restart "$SMOKE" 2>"$WORK/restart.err")"; RC=$?
NEW_PID="$(json "$PJ" pid)"
if [ "$RC" -eq 0 ] && [ "$NEW_PID" != "$PID" ] && pd status "$SMOKE" >/dev/null 2>&1 \
  && grep -qx "SMOKE=$SMOKE" <<<"$OUT" && grep -qx "HEAD=$HEAD_SHA" <<<"$OUT" \
  && grep -qx "URL=$(pd url "$SMOKE")" <<<"$OUT"; then
  pass "restart starts the stopped preview on the same home with start's output contract"
else fail "restart starts the stopped preview on the same home with start's output contract" "rc=$RC $(cat "$WORK/restart.err")"; fi
[ "$(json "$PJ" launcher_pid)" = "$$" ] && [ -n "$(json "$PJ" launcher_started)" ] \
  && pass "restart updates the launcher record" || fail "restart updates the launcher record"
[ "$(cat "$SMOKE/config/saved-state.json")" = saved ] && [ "$(cat "$SMOKE/home/restore-note")" = note ] \
  && pass "restart preserves saved state and restore notes" || fail "restart preserves saved state and restore notes"
ok "restart retains the script-generated token" "token changed" -- node -e '
  const fs=require("fs"),read=f=>JSON.parse(fs.readFileSync(f));
  if(read(process.argv[1]).apiToken!==read(process.argv[2]).apiToken)process.exit(1)' "$CFG" "$WORK/restart-config.bak"
ok "restart keeps the exact isolated environment and disabled keychains" "environment changed" -- node -e '
  const fs=require("fs"),e=JSON.parse(fs.readFileSync(process.argv[1])),s=process.argv[2];
  const keys=Object.keys(e).filter(k=>k!=="__CF_USER_TEXT_ENCODING").sort().join(" ");
  if(keys!==process.argv[3]||e.HOME!==s+"/home"||e.CHROXY_CONFIG_DIR!==s+"/config"||e.TMPDIR!==s+"/tmp"||
    e.PATH!==s+"/bin:/usr/bin:/bin:/usr/sbin:/sbin"||e.CHROXY_DISABLE_KEYCHAIN!=="1"||e.CHROXY_CRED_DISABLE_KEYCHAIN!=="1")process.exit(1)' "$ENVJ" "$SMOKE" "$WANT"
OUT="$(pd restart "$SMOKE" 2>"$WORK/restart.err")"; RC=$?
[ "$RC" -eq 0 ] && ! kill -0 "$NEW_PID" 2>/dev/null && pd status "$SMOKE" >/dev/null 2>&1 \
  && pass "restart stops a running preview by its recorded PID before relaunching" \
  || fail "restart stops a running preview by its recorded PID before relaunching" "rc=$RC $(cat "$WORK/restart.err")"
pd stop "$SMOKE" >/dev/null 2>&1

# Every rejection must leave the tree byte-for-byte/metadata unchanged, without
# even stopping the old daemon. Snapshot with lstat (never follow a symlink).
snapshot_preview() { node -e '
  const fs=require("fs"),path=require("path"),crypto=require("crypto"),out=[];
  const walk=p=>{const s=fs.lstatSync(p);out.push([p,s.mode,s.uid,s.mtimeMs,s.size,
    s.isSymbolicLink()?fs.readlinkSync(p):s.isFile()?crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex"):""]);
    if(s.isDirectory())for(const n of fs.readdirSync(p).sort())walk(path.join(p,n))};
  walk(process.argv[1]);console.log(JSON.stringify(out))' "$1"; }
restart_refused() {
  local label="$1" dir="$2" before after rc; shift 2
  before="$(snapshot_preview "$SMOKE")"
  pd restart "$dir" "$@" >"$WORK/refuse.out" 2>"$WORK/refuse.err"; rc=$?
  after="$(snapshot_preview "$SMOKE")"
  if [ "$rc" -eq 2 ] && [ "$before" = "$after" ] && [ ! -s "$WORK/refuse.out" ]; then pass "$label";
  else fail "$label" "rc=$rc $(cat "$WORK/refuse.err")"; fi
}
# Keep the interpreter path fixed so no neighbouring path guard can mask this.
mkdir "$WORK/old-node"
REAL_NODE="$(command -v node)"
# Exercise the real guard with hostile caller options and a symlinked CLI.
sed -n '/^check_runtime() {$/,/^}$/p' "$PD" >"$WORK/check-runtime.sh"
ln -s "$STUB_OK" "$WORK/linked-cli.js"
if ( ROOT="$REPO_ROOT"; NODE_BIN="$(dirname "$(command -v node)")"; export NODE_OPTIONS='--require /missing/caller.cjs'; source "$WORK/check-runtime.sh"; check_runtime "$STUB_OK" ) >"$WORK/check.out" 2>&1; then
  pass "runtime driver clears caller NODE_OPTIONS"
else fail "runtime driver clears caller NODE_OPTIONS" "$(cat "$WORK/check.out")"; fi
if ( ROOT="$REPO_ROOT"; NODE_BIN="$(dirname "$(command -v node)")"; source "$WORK/check-runtime.sh"; check_runtime "$WORK/linked-cli.js" ) >"$WORK/check.out" 2>&1; then
  pass "runtime guard finds keeper beside canonical CLI"
else fail "runtime guard finds keeper beside canonical CLI" "$(cat "$WORK/check.out")"; fi

sed -n '/^resolve_node_dir() {$/,/^}$/p' "$PD" | sed "s|/opt/homebrew/opt/node@22/bin|$WORK/resolver-good|" >"$WORK/resolve-node.sh"
mkdir "$WORK/resolver-old" "$WORK/resolver-good"
printf '#!/bin/sh\necho v22.12.0\n' >"$WORK/resolver-old/node"
printf '#!/bin/sh\necho v22.13.0\n' >"$WORK/resolver-good/node"
chmod +x "$WORK/resolver-old/node" "$WORK/resolver-good/node"
if [ "$( PATH="$WORK/resolver-old:$PATH"; unset PREVIEW_DAEMON_NODE_DIR; source "$WORK/resolve-node.sh"; resolve_node_dir )" = "$WORK/resolver-good" ]; then pass "node resolver skips out-of-range PATH candidate"; else fail "node resolver skips out-of-range PATH candidate"; fi
if ( PREVIEW_DAEMON_NODE_DIR="$WORK/no-node"; source "$WORK/resolve-node.sh"; resolve_node_dir ) >"$WORK/resolve.out" 2>"$WORK/resolve.err"; then fail "node resolver names an empty explicit directory"; else grep -q "$WORK/no-node/node" "$WORK/resolve.err" && pass "node resolver names an empty explicit directory" || fail "node resolver names an empty explicit directory"; fi

printf '%s\n' v22.13.0 >"$WORK/runtime-version"
cat >"$WORK/old-node/node" <<SH
#!/usr/bin/env bash
if [ "\${1:-}" = --version ]; then read -r version <"$WORK/runtime-version"; printf '%s\\n' "\$version"; exit 0; fi
exec "$REAL_NODE" "\$@"
SH
chmod +x "$WORK/old-node/node"
OUT="$(PREVIEW_DAEMON_NODE_DIR="$WORK/old-node" pd start 2>"$WORK/runtime.err")"; RC=$?
RUNTIME_SMOKE="$(sed -n 's/^SMOKE=//p' <<<"$OUT")"
if [ "$RC" -ne 0 ] || [ -z "$RUNTIME_SMOKE" ]; then
  echo "HARNESS BROKEN: runtime fixture did not start: $(cat "$WORK/runtime.err")" >&2
  exit 1
fi
RUNTIME_PID="$(json "$RUNTIME_SMOKE/preview.json" pid)"
RUNTIME_BEFORE="$(snapshot_preview "$RUNTIME_SMOKE")"
printf '%s\n' v22.12.0 >"$WORK/runtime-version"
PREVIEW_DAEMON_NODE_DIR="$WORK/old-node" pd restart "$RUNTIME_SMOKE" >"$WORK/runtime.out" 2>"$WORK/runtime.err"; RC=$?
RUNTIME_AFTER="$(snapshot_preview "$RUNTIME_SMOKE")"
if [ "$RC" -eq 1 ] && [ "$RUNTIME_BEFORE" = "$RUNTIME_AFTER" ] && kill -0 "$RUNTIME_PID" 2>/dev/null; then
  pass "unsupported replacement runtime refuses restart without stopping or writing"
else fail "unsupported replacement runtime refuses restart without stopping or writing" "rc=$RC $(cat "$WORK/runtime.err")"; fi
grep -q '22.13' "$WORK/runtime.err" && [ ! -s "$WORK/runtime.out" ] \
  && pass "runtime refusal reports the required range without start output" \
  || fail "runtime refusal reports the required range without start output"
BEFORE="$(count_smoke_dirs)"
PREVIEW_DAEMON_NODE_DIR="$WORK/old-node" pd start >"$WORK/runtime.out" 2>"$WORK/runtime.err"; RC=$?
[ "$RC" -eq 1 ] && [ "$BEFORE" = "$(count_smoke_dirs)" ] \
  && pass "unsupported replacement runtime refuses a fresh start before preview creation" \
  || fail "unsupported replacement runtime refuses a fresh start before preview creation" "rc=$RC"
printf '%s\n' v22.13.0 >"$WORK/runtime-version"
PREVIEW_DAEMON_NODE_DIR="$WORK/old-node" pd clean "$RUNTIME_SMOKE" >/dev/null 2>&1

# Exercise the retained state through the restart path, with a live stub so a
# refusal proves it occurs before stop. Both recovery generations are checked.
pd restart "$SMOKE" >/dev/null 2>&1
STATE_PID="$(json "$PJ" pid)"
STATE="$SMOKE/config/session-state.json"
env HOME="$HOME_T" CHROXY_CONFIG_DIR="$WORK/serializer-config" CHROXY_DISABLE_KEYCHAIN=1 CHROXY_CRED_DISABLE_KEYCHAIN=1 \
  node "$REPO_ROOT/scripts/__tests__/preview-session-fixture.mjs" fixture "$SMOKE" "$WORK/valid-state.json" \
  >"$WORK/serializer.out" 2>"$WORK/serializer.err"; RC=$?
[ "$RC" -eq 0 ] && pass "state fixture is generated by the real SessionManager serializer" \
  || { fail "state fixture is generated by the real SessionManager serializer" "$(cat "$WORK/serializer.err")"; exit 1; }

state_refused() {
  local name="$1" field="$2" value="$3" file="$4"
  cp "$WORK/valid-state.json" "$STATE"; cp "$WORK/valid-state.json" "$STATE.bak"
  node -e 'const fs=require("fs"),[f,k,v]=process.argv.slice(1),s=JSON.parse(fs.readFileSync(f));s.sessions[0][k]=JSON.parse(v);fs.writeFileSync(f,JSON.stringify(s))' "$file" "$field" "$value"
  restart_refused "$name" "$SMOKE"
  if ! grep -qF "$file field sessions[0].$field:" "$WORK/refuse.err" || ! kill -0 "$STATE_PID" 2>/dev/null; then
    fail "$name identifies file/field and leaves daemon alive" "$(cat "$WORK/refuse.err")"
  else pass "$name identifies file/field and leaves daemon alive"; fi
}
for state_file in "$STATE" "$STATE.bak"; do
  state_refused "restart refuses outside cwd in $(basename "$state_file")" cwd "\"$HOME_T\"" "$state_file"
done
ln -s "$HOME_T" "$WORK/cwd-escape"
state_refused "restart refuses a realpath cwd escape" cwd "\"$WORK/cwd-escape\"" "$STATE"
rm "$WORK/cwd-escape"
for mode in auto bypassPermissions dangerouslySkipPermissions unknown; do
  state_refused "restart refuses state permission mode $mode" permissionMode "\"$mode\"" "$STATE"
done
state_refused "restart refuses dangerous preferred mode" preferredPermissionMode '"auto"' "$STATE.bak"
state_refused "restart refuses unknown state provider" provider '"not-registered"' "$STATE"
state_refused "restart refuses shell state provider" provider '"user-shell"' "$STATE"
state_refused "restart refuses unknown launch field" command '"/bin/sh"' "$STATE"
state_refused "restart refuses escaped worktree path" worktreePath "\"$HOME_T\"" "$STATE.bak"
state_refused "restart refuses broad codex sandbox" codexSandbox '"danger-full-access"' "$STATE"
state_refused "restart refuses unconfigured native resume" nativeResume '{}' "$STATE"
state_refused "restart refuses configured state connection" agentConnection '{"provenance":{"source":"configured"},"id":"other"}' "$STATE"
for bad_shape in 'messageCounter:"seven"' 'history:{}' 'cumulativeUsage:[]' 'sessionBudget:"cost"' 'pendingFollowUps:[1]' 'disabledMcpServers:[1]' 'lastActivityAt:"now"' 'failedRestore:[]'; do
  state_refused "restart refuses malformed ${bad_shape%%:*}" "${bad_shape%%:*}" "${bad_shape#*:}" "$STATE"
done
for state_file in "$STATE" "$STATE.bak"; do
  cp "$WORK/valid-state.json" "$STATE"; cp "$WORK/valid-state.json" "$STATE.bak"
  echo '{invalid' >"$state_file"
  restart_refused "restart refuses invalid JSON in $(basename "$state_file")" "$SMOKE"
done
cp "$WORK/valid-state.json" "$STATE"; cp "$WORK/valid-state.json" "$STATE.bak"
mkdir -p "$SMOKE/config/archive"
ARCHIVE="$SMOKE/config/archive/preview.json.gz"
node -e 'const fs=require("fs"),{gzipSync}=require("zlib");fs.writeFileSync(process.argv[2],gzipSync(JSON.stringify({version:1,archivedAt:Date.now(),reason:"closed",saved:JSON.parse(fs.readFileSync(process.argv[1])).sessions[0]})))' "$WORK/valid-state.json" "$ARCHIVE"
cp "$ARCHIVE" "$WORK/archive.gz"
node -e 'const fs=require("fs"),z=require("zlib"),f=process.argv[1],r=JSON.parse(z.gunzipSync(fs.readFileSync(f)));r.saved.cwd=process.argv[2];fs.writeFileSync(f,z.gzipSync(JSON.stringify(r)))' "$ARCHIVE" "$HOME_T"
restart_refused "restart refuses an archived cwd outside the fixture before stopping" "$SMOKE"
grep -qF "$ARCHIVE field saved.cwd:" "$WORK/refuse.err" && kill -0 "$STATE_PID" 2>/dev/null \
  && pass "archive refusal names file and saved field and leaves daemon alive" || fail "archive refusal names file and saved field and leaves daemon alive"
cp "$WORK/archive.gz" "$ARCHIVE"
OLD_STATE_INODE="$(node -e 'console.log(require("fs").statSync(process.argv[1]).ino)' "$STATE")"
pd restart "$SMOKE" >/dev/null 2>"$WORK/state-restart.err"; RC=$?
if [ "$RC" -eq 0 ] && pd status "$SMOKE" >/dev/null 2>&1 && node -e '
  const fs=require("fs"),[f,expected,old]=process.argv.slice(1),want=JSON.parse(fs.readFileSync(expected))
  for(const p of [f,f+".bak"]){const st=fs.statSync(p);if((st.mode&511)!==384||JSON.stringify(JSON.parse(fs.readFileSync(p)))!==JSON.stringify(want))process.exit(1)}
  if(String(fs.statSync(f).ino)!==old)process.exit(1)' "$STATE" "$WORK/valid-state.json" "$OLD_STATE_INODE"; then
  pass "valid primary and backup state stay untouched at 0600"
else fail "valid primary and backup state stay untouched at 0600" "rc=$RC $(cat "$WORK/state-restart.err")"; fi
cmp -s "$ARCHIVE" "$WORK/archive.gz" && pass "valid archived session survives restart byte-for-byte" || fail "valid archived session survives restart byte-for-byte"
rm -rf "$SMOKE/config/archive"
pd stop "$SMOKE" >/dev/null 2>&1
rm "$STATE"
pd restart "$SMOKE" >/dev/null 2>"$WORK/state-restart.err"; RC=$?
[ "$RC" -eq 0 ] && [ ! -e "$STATE" ] && node -e 'const fs=require("fs");if(JSON.stringify(JSON.parse(fs.readFileSync(process.argv[1])))!==JSON.stringify(JSON.parse(fs.readFileSync(process.argv[2]))))process.exit(1)' "$STATE.bak" "$WORK/valid-state.json" \
  && pass "valid backup-only state remains available for daemon recovery" || fail "valid backup-only state remains available for daemon recovery" "rc=$RC"
pd stop "$SMOKE" >/dev/null 2>&1
rm -f "$STATE" "$STATE.bak"
for operation in restart stop clean status url; do
  PREVIEW_DAEMON_DIR="$SMOKE/" pd "$operation" "$SMOKE" >/dev/null 2>&1; RC=$?
  [ "$RC" -eq 2 ] && pass "$operation keeps PREVIEW_DAEMON_DIR spelling strict" || fail "$operation keeps PREVIEW_DAEMON_DIR spelling strict" "rc=$RC"
  pd "$operation" "$SMOKE/" >/dev/null 2>&1; RC=$?
  [ "$RC" -eq 2 ] && pass "$operation keeps smoke argument spelling strict" || fail "$operation keeps smoke argument spelling strict" "rc=$RC"
done
# The authority contains identity + a hash, never the bearer token.
REGISTRY="$HOME_T/chroxy-previews/.preview-registry"
CREATION="$REGISTRY/$(basename "$SMOKE").json"
ok "creation registry binds device/inode/owner and token hash outside the preview" "invalid creation record" -- node -e '
  const fs=require("fs"),crypto=require("crypto"),[s,f]=process.argv.slice(1),r=JSON.parse(fs.readFileSync(f)),st=fs.statSync(s),t=JSON.parse(fs.readFileSync(s+"/config/config.json")).apiToken;
  if(r.smoke!==s||r.name!==require("path").basename(s)||r.dev!==st.dev||r.ino!==st.ino||r.uid!==st.uid||!r.createdAt||r.tokenHash!==crypto.createHash("sha256").update(t).digest("hex")||fs.readFileSync(f,"utf8").includes(t)||(fs.statSync(f).mode&511)!==384||(fs.statSync(require("path").dirname(f)).mode&511)!==448)process.exit(1)' "$SMOKE" "$CREATION"
mv "$CREATION" "$WORK/held-creation"
restart_refused "restart refuses missing out-of-tree provenance despite valid marker" "$SMOKE"
mv "$WORK/held-creation" "$CREATION"
cp "$CREATION" "$WORK/creation.bak"
for field in dev ino uid smoke; do
  node -e 'const fs=require("fs"),f=process.argv[1],k=process.argv[2],r=JSON.parse(fs.readFileSync(f));r[k]=k==="smoke"?r[k]+"x":r[k]+1;fs.writeFileSync(f,JSON.stringify(r))' "$CREATION" "$field"
  restart_refused "restart refuses changed creation identity $field" "$SMOKE"
  cp "$WORK/creation.bak" "$CREATION"
done
# Even matching in-tree tokens cannot forge the out-of-tree hash.
cp "$CFG" "$WORK/token-config.bak"; cp "$SMOKE/.preview-origin.json" "$WORK/token-origin.bak"
node -e 'const fs=require("fs");for(const f of process.argv.slice(1)){const r=JSON.parse(fs.readFileSync(f));r.apiToken="a".repeat(48);fs.writeFileSync(f,JSON.stringify(r))}' "$CFG" "$SMOKE/.preview-origin.json"
restart_refused "restart refuses matching forged in-tree tokens" "$SMOKE"
cp "$WORK/token-config.bak" "$CFG"; cp "$WORK/token-origin.bak" "$SMOKE/.preview-origin.json"
# Preserve both newline spellings as real directory names: command substitution
# must never turn them into an accepted neighbouring preview.
for suffix in $'\n' $'\nembedded'; do
  NEWLINE_DIR="$SMOKE$suffix"
  cp -R "$SMOKE" "$NEWLINE_DIR"
  restart_refused "restart refuses smoke name containing $(printf %q "$suffix")" "$NEWLINE_DIR"
  PREVIEW_DAEMON_DIR="$NEWLINE_DIR" restart_refused "restart refuses PREVIEW_DAEMON_DIR containing $(printf %q "$suffix")" "$SMOKE"
  rm -rf "$NEWLINE_DIR"
done
for spelling in "$SMOKE/" "$SMOKE/../$(basename "$SMOKE")" "${SMOKE#/}" "$SMOKE"$'\t'; do
  restart_refused "restart refuses ambiguous spelling $(printf %q "$spelling")" "$spelling"
done
for rel in .preview-origin.json config/config.json config/stub-env.json; do
  chmod 644 "$SMOKE/$rel"
  restart_refused "restart refuses readable token-bearing $rel" "$SMOKE"
  chmod 600 "$SMOKE/$rel"
done
for rel in '' /config /home /tmp; do
  chmod 755 "$SMOKE$rel"
  restart_refused "restart refuses exposed directory smoke$rel" "$SMOKE"
  chmod 700 "$SMOKE$rel"
done
# A lock held by this harness is live; no script operation may interleave.
LOCK="$REGISTRY/$(basename "$SMOKE").lock"
mkdir -m 700 "$LOCK"
LSTART="$(ps -o lstart= -p $$ | sed -e 's/^ *//' -e 's/ *$//' -e 's/  */ /g')"
mkdir -m 700 "$LOCK/owner.$$.$LSTART"
restart_refused "restart refuses a live operation lock without tree changes" "$SMOKE"
for operation in stop clean; do
  pd "$operation" "$SMOKE" >/dev/null 2>&1; RC=$?
  [ "$RC" -eq 2 ] && [ -d "$SMOKE" ] && pass "$operation honours the preview operation lock" || fail "$operation honours the preview operation lock" "rc=$RC"
done
PREVIEW_DAEMON_MAX_AGE=1 pd sweep >"$WORK/locked-sweep.out" 2>&1; RC=$?
[ "$RC" -eq 0 ] && [ -d "$SMOKE" ] && grep -q "skip (locked)" "$WORK/locked-sweep.out" && pass "sweep skips a locked preview without failure" || fail "sweep skips a locked preview without failure" "rc=$RC"
PREVIEW_DAEMON_MAX_AGE=1 pd sweep --dry-run >"$WORK/locked-sweep.out" 2>&1; RC=$?
[ "$RC" -eq 0 ] && grep -q "skip (locked)" "$WORK/locked-sweep.out" && pass "dry-run sweep also skips a locked preview" || fail "dry-run sweep also skips a locked preview" "rc=$RC"
# PID reuse is stale, even when that PID is currently alive; no signal is sent.
rmdir "$LOCK/owner.$$.$LSTART"
mkdir -m 700 "$LOCK/owner.$$.Mon Jan 1 00:00:00 2001"
pd stop "$SMOKE" >/dev/null 2>&1; RC=$?
[ "$RC" -eq 0 ] && [ ! -d "$LOCK" ] && pass "stale lock is reclaimed by PID and start time without signalling its reused PID" || fail "stale lock is reclaimed by PID and start time without signalling its reused PID" "rc=$RC"
mkdir -m 700 "$LOCK" "$LOCK/owner.999999.Mon Jan 1 00:00:00 2001"
pd stop "$SMOKE" >/dev/null 2>&1; RC=$?
[ "$RC" -eq 0 ] && [ ! -e "$LOCK" ] && pass "a dead PID operation lock is reclaimed" || fail "a dead PID operation lock is reclaimed" "rc=$RC"
for round in $(seq 1 8); do
  tracked_helper env HOME="$HOME_T" bash "$PD" stop "$SMOKE" >"$WORK/lock-$round.out" 2>&1 &
  track_pid "$!"
done
wait
pd stop "$SMOKE" >/dev/null 2>&1; RC=$?
[ "$RC" -eq 0 ] && [ ! -e "$LOCK" ] && pass "ordinary concurrent lock contenders leave no stranded ownerless lock" || fail "ordinary concurrent lock contenders leave no stranded ownerless lock" "rc=$RC"
# Legacy ownerless locks are busy briefly, then reclaimable. Atomic publication
# itself is interrupted by a node wrapper immediately before rename(2).
mkdir -m 700 "$LOCK"
restart_refused "a fresh ownerless lock is temporarily busy" "$SMOKE"
node -e 'const fs=require("fs"),t=new Date(Date.now()-20000);fs.utimesSync(process.argv[1],t,t)' "$LOCK"
pd stop "$SMOKE" >/dev/null 2>&1; RC=$?
[ "$RC" -eq 0 ] && [ ! -e "$LOCK" ] && pass "an old ownerless lock is reclaimed" || fail "an old ownerless lock is reclaimed" "rc=$RC"
REAL_NODE="$BUILD_NODE"
mkdir "$WORK/interrupt-node"
cat >"$WORK/interrupt-node/node" <<SH
#!/usr/bin/env bash
if [[ "\${2:-}" == *'renameSync(process.argv[1],process.argv[2])'* ]]; then
  echo interrupted >"$WORK/lock-interrupted"
  kill -TERM "\$PPID"
  exit 143
fi
exec "$REAL_NODE" "\$@"
SH
chmod +x "$WORK/interrupt-node/node"
for prior in absent stale; do
  if [ "$prior" = stale ]; then mkdir -m 700 "$LOCK" "$LOCK/owner.999999.Mon Jan 1 00:00:00 2001"; fi
  rm -f "$WORK/lock-interrupted"
  PREVIEW_DAEMON_NODE_DIR="$WORK/interrupt-node" pd stop "$SMOKE" >/dev/null 2>&1; RC=$?
  pd stop "$SMOKE" >"$WORK/after-lock-interrupt.out" 2>&1; RETRY_RC=$?
  [ "$RC" -eq 143 ] && [ -s "$WORK/lock-interrupted" ] && [ "$RETRY_RC" -eq 0 ] && [ ! -e "$LOCK" ] \
    && pass "interrupted $prior lock publication leaves subsequent stop usable" \
    || fail "interrupted $prior lock publication leaves subsequent stop usable" "rc=$RC retry=$RETRY_RC"
done
cp "$PJ" "$WORK/restart-record.bak"
restart_refused "restart refuses an empty smoke path" ""
mkdir -p "$WORK/chroxy-smoke.outside/config"
cp "$PJ" "$WORK/chroxy-smoke.outside/preview.json"
restart_refused "restart refuses a directory outside the previews root" "$WORK/chroxy-smoke.outside"
ln -s "$SMOKE" "$HOME_T/chroxy-previews/chroxy-smoke.link"
restart_refused "restart refuses a symlinked smoke directory" "$HOME_T/chroxy-previews/chroxy-smoke.link"
rm "$HOME_T/chroxy-previews/chroxy-smoke.link"
ln -s "$HOME_T/chroxy-previews" "$HOME_T/root-link"
restart_refused "restart refuses a symlink in a path ancestor" "$HOME_T/root-link/$(basename "$SMOKE")"
rm "$HOME_T/root-link"
mv "$PJ" "$WORK/held-record"
restart_refused "restart refuses a directory missing preview.json" "$SMOKE"
mv "$WORK/held-record" "$PJ"
if [ -f "$SMOKE/.preview-origin.json" ]; then mv "$SMOKE/.preview-origin.json" "$WORK/held-origin"; fi
restart_refused "restart refuses a directory missing the origin marker" "$SMOKE"
if [ -f "$WORK/held-origin" ]; then mv "$WORK/held-origin" "$SMOKE/.preview-origin.json"; fi
chmod 777 "$SMOKE"
restart_refused "restart refuses a world-writable smoke directory" "$SMOKE"
chmod 700 "$SMOKE"
chmod 770 "$SMOKE/config"
restart_refused "restart refuses a group-writable config directory" "$SMOKE"
chmod 700 "$SMOKE/config"
cp "$CFG" "$WORK/current-config.bak"
cp "$SMOKE/.preview-origin.json" "$WORK/origin.bak"
node -e 'const fs=require("fs");for(const f of process.argv.slice(1)){const c=JSON.parse(fs.readFileSync(f));c.apiToken=[c.apiToken];fs.writeFileSync(f,JSON.stringify(c))}' "$CFG" "$SMOKE/.preview-origin.json"
restart_refused "restart requires a string token in the origin marker" "$SMOKE"
cp "$WORK/current-config.bak" "$CFG"; cp "$WORK/origin.bak" "$SMOKE/.preview-origin.json"
for key in noAuth apiToken host tunnel port dangerouslySkipPermissions externalUrl mcpServers codexBinary notifications providers; do
  node -e 'const fs=require("fs"),f=process.argv[1],k=process.argv[2],c=JSON.parse(fs.readFileSync(f));
    c[k]=k==="apiToken"?"env:API_TOKEN":k==="providers"?{anthropicCompatible:[{id:"bad",apiKeyEnv:"SECRET"}]}:true;
    fs.writeFileSync(f,JSON.stringify(c))' "$CFG" "$key"
  restart_refused "restart refuses tampered config key $key without changing files" "$SMOKE"
  cp "$WORK/current-config.bak" "$CFG"
done
for rel in config/config.json preview.json daemon.log; do
  mv "$SMOKE/$rel" "$WORK/held-file"
  ln -s "$WORK/held-file" "$SMOKE/$rel"
  restart_refused "restart refuses a symlinked $rel" "$SMOKE"
  rm "$SMOKE/$rel"; mv "$WORK/held-file" "$SMOKE/$rel"
done
ln "$CFG" "$WORK/config-hardlink"
restart_refused "restart refuses hard-linked files" "$SMOKE"
rm "$WORK/config-hardlink"
echo '{invalid' >"$CFG"
restart_refused "restart refuses invalid config JSON" "$SMOKE"
cp "$WORK/current-config.bak" "$CFG"
echo '{}' >"$PJ"
restart_refused "restart refuses an invalid preview record" "$SMOKE"
cp "$WORK/restart-record.bak" "$PJ"
for refused_port in 8765 3131 8080 3000 08765 0 65536; do
  PREVIEW_DAEMON_PORT="$refused_port" restart_refused "restart refuses port override $refused_port" "$SMOKE"
done
ln -s "$WORK" "$SMOKE/home/escape"
restart_refused "restart refuses a symlink hidden in the isolated home" "$SMOKE"
rm "$SMOKE/home/escape"
echo '#!/bin/sh' >"$SMOKE/bin/claude"; chmod +x "$SMOKE/bin/claude"
restart_refused "restart refuses extra programs in its node-only PATH" "$SMOKE"
rm "$SMOKE/bin/claude"
pd restart "$SMOKE" --expect-head deadbeefdeadbeef >/dev/null 2>&1; RC=$?
[ "$RC" -eq 3 ] && pass "restart honours --expect-head before stopping or launching" || fail "restart honours --expect-head before stopping or launching" "rc=$RC"
CLI="$STUB_WRONGROOT" pd restart "$SMOKE" >/dev/null 2>&1; RC=$?
[ "$RC" -eq 1 ] && [ -f "$SMOKE/config/saved-state.json" ] && [ -f "$PJ" ] \
  && pass "a failed restart preserves the home and its record" || fail "a failed restart preserves the home and its record" "rc=$RC"
pd restart "$SMOKE" >/dev/null 2>"$WORK/retry.err"; RC=$?
[ "$RC" -eq 0 ] && pd status "$SMOKE" >/dev/null 2>&1 \
  && pass "the same home can be retried after a failed restart" || fail "the same home can be retried after a failed restart" "rc=$RC $(cat "$WORK/retry.err")"
# Model interruption between record/config publications in either order.
for changed in config record; do
  pd stop "$SMOKE" >/dev/null 2>&1
  if [ "$changed" = config ]; then PORT_FILE="$CFG"; else PORT_FILE="$PJ"; fi
  node -e 'const fs=require("fs"),f=process.argv[1],r=JSON.parse(fs.readFileSync(f));r.port=r.port===25001?25002:25001;fs.writeFileSync(f,JSON.stringify(r))' "$PORT_FILE"
  pd restart "$SMOKE" >/dev/null 2>"$WORK/interrupted-port.err"; RC=$?
  [ "$RC" -eq 0 ] && [ "$(json "$CFG" port)" = "$(json "$PJ" port)" ] && pd status "$SMOKE" >/dev/null 2>&1 \
    && pass "restart recovers interrupted $changed port publication" || fail "restart recovers interrupted $changed port publication" "rc=$RC $(cat "$WORK/interrupted-port.err")"
done
pd stop "$SMOKE" >/dev/null 2>&1
OLD_PORT="$(json "$PJ" port)"
tracked_helper node -e 'require("net").createServer().listen(Number(process.argv[1]),"127.0.0.1",()=>console.log("ready"))' "$OLD_PORT" >"$WORK/foreign-old-port" &
LISTENER_PID=$!; track_pid "$LISTENER_PID"
for _ in $(seq 1 50); do [ -s "$WORK/foreign-old-port" ] && break; sleep 0.1; done
pd restart "$SMOKE" >/dev/null 2>"$WORK/foreign-old-port.err"; RC=$?
[ "$RC" -eq 0 ] && kill -0 "$LISTENER_PID" 2>/dev/null && [ "$(json "$PJ" port)" != "$OLD_PORT" ] && pd status "$SMOKE" >/dev/null 2>&1 \
  && pass "restart leaves a foreign listener on the stopped daemon old port alive" || fail "restart leaves a foreign listener on the stopped daemon old port alive" "rc=$RC $(cat "$WORK/foreign-old-port.err")"
kill "$LISTENER_PID"; wait "$LISTENER_PID" 2>/dev/null; untrack "$LISTENER_PID"; LISTENER_PID=''
# A busy override must not sacrifice the healthy old listener; its own port works.
PID="$(json "$PJ" pid)"; OWN_PORT="$(json "$PJ" port)"
tracked_helper node -e 'const s=require("net").createServer();s.listen(0,"127.0.0.1",()=>console.log(s.address().port))' >"$WORK/restart-busy.port" &
LISTENER_PID=$!; track_pid "$LISTENER_PID"
for _ in $(seq 1 50); do [ -s "$WORK/restart-busy.port" ] && break; sleep 0.1; done
BUSY="$(cat "$WORK/restart-busy.port")"
PREVIEW_DAEMON_PORT="$BUSY" restart_refused "occupied override is refused before stopping a running preview" "$SMOKE"
pd status "$SMOKE" >/dev/null 2>&1 && [ "$(json "$PJ" pid)" = "$PID" ] \
  && pass "occupied override leaves the old PID running and healthy" || fail "occupied override leaves the old PID running and healthy"
kill "$LISTENER_PID"; wait "$LISTENER_PID" 2>/dev/null; LISTENER_PID=''
PREVIEW_DAEMON_PORT="$OWN_PORT" pd restart "$SMOKE" >"$WORK/own-port.out" 2>"$WORK/own-port.err"; RC=$?
[ "$RC" -eq 0 ] && [ "$(json "$PJ" port)" = "$OWN_PORT" ] && pd status "$SMOKE" >/dev/null 2>&1 \
  && pass "restart allows its own current listener as the port override" || fail "restart allows its own current listener as the port override" "rc=$RC $(cat "$WORK/own-port.err")"
# Invalid input must not even stop an existing healthy preview.
PID="$(json "$PJ" pid)"
node -e 'const fs=require("fs"),f=process.argv[1],c=JSON.parse(fs.readFileSync(f));c.noAuth=true;fs.writeFileSync(f,JSON.stringify(c))' "$CFG"
restart_refused "invalid config is refused before stopping a running preview" "$SMOKE"
kill -0 "$PID" 2>/dev/null && pass "a refused restart leaves the running daemon alive" || fail "a refused restart leaves the running daemon alive"

# Stop can run code in the old process: never launch on what it rewrites.
CLI="$(make_stub rewrite-on-stop)" pd start >"$WORK/stop-edit.out" 2>/dev/null
EDIT_SMOKE="$(sed -n 's/^SMOKE=//p' "$WORK/stop-edit.out")"
pd restart "$EDIT_SMOKE" >/dev/null 2>"$WORK/stop-edit.err"; RC=$?
if [ "$RC" -eq 0 ] && node -e 'const c=JSON.parse(require("fs").readFileSync(process.argv[1]));if("noAuth" in c)process.exit(1)' "$EDIT_SMOKE/config/config.json" && pd status "$EDIT_SMOKE" >/dev/null 2>&1; then
  pass "restart publishes the validated in-memory config despite stop-time edits"
else fail "restart publishes the validated in-memory config despite stop-time edits" "rc=$RC $(cat "$WORK/stop-edit.err")"; fi
pd clean "$EDIT_SMOKE" >/dev/null 2>&1
for mode in invalid-state-on-stop history-on-stop archive-on-stop; do
  CLI="$(make_stub "$mode")" pd start >"$WORK/stop-edit.out" 2>/dev/null
  EDIT_SMOKE="$(sed -n 's/^SMOKE=//p' "$WORK/stop-edit.out")"
  EDIT_PID="$(json "$EDIT_SMOKE/preview.json" pid)"
  if [ "$mode" = archive-on-stop ]; then
    mkdir -p "$EDIT_SMOKE/config/archive"
    node -e 'const fs=require("fs"),z=require("zlib"),s=process.argv[1];fs.writeFileSync(s+"/config/archive/preview.json.gz",z.gzipSync(JSON.stringify({saved:{cwd:s+"/fixture",name:"Original"}})))' "$EDIT_SMOKE"
  fi
  pd restart "$EDIT_SMOKE" >/dev/null 2>"$WORK/stop-edit.err"; RC=$?
  if [ "$mode" = history-on-stop ]; then
    if [ "$RC" -eq 0 ] && node -e 'const fs=require("fs"),s=process.argv[1];for(const n of ["session-state.json","session-state.json.bak"])if(JSON.parse(fs.readFileSync(s+"/config/"+n)).sessions[0].history[0].content!=="Saved at SIGTERM")process.exit(1)' "$EDIT_SMOKE"; then
      pass "running restart preserves primary and backup history written at shutdown"
    else fail "running restart preserves primary and backup history written at shutdown" "rc=$RC $(cat "$WORK/stop-edit.err")"; fi
  elif [ "$mode" = archive-on-stop ]; then
    if [ "$RC" -eq 0 ] && pd status "$EDIT_SMOKE" >/dev/null 2>&1 && node -e 'const fs=require("fs"),z=require("zlib"),r=JSON.parse(z.gunzipSync(fs.readFileSync(process.argv[1])));if(r.saved.name!=="Saved at SIGTERM")process.exit(1)' "$EDIT_SMOKE/config/archive/preview.json.gz"; then
      pass "restart accepts and preserves the archive shutdown drain"
    else fail "restart accepts and preserves the archive shutdown drain" "rc=$RC $(cat "$WORK/stop-edit.err")"; fi
  elif [ "$RC" -eq 2 ] && [ "$(json "$EDIT_SMOKE/preview.json" pid)" = "$EDIT_PID" ] && ! kill -0 "$EDIT_PID" 2>/dev/null && grep -q 'without launching' "$WORK/stop-edit.err"; then
    pass "restart aborts without launching after $mode"
  else fail "restart aborts without launching after $mode" "rc=$RC $(cat "$WORK/stop-edit.err")"; fi
  pd clean "$EDIT_SMOKE" >/dev/null 2>&1
done

# Intercept only check_state invocations, after their output is captured but
# before the caller can sample liveness or use the validation result. No sleeps
# race the shell: the wrapper waits for the specific tracked stub to exit.
mkdir "$WORK/validation-node"
cat >"$WORK/validation-node/node" <<SH
#!/usr/bin/env bash
if [ "\${1:-}" = -e ] && [[ "\${2:-}" == *'const {gunzipSync}'* ]]; then
  "$BUILD_NODE" --require "$WORK/archive-read-monitor.cjs" "\$@"
  rc=\$?
  [ "\$rc" -eq 0 ] || exit "\$rc"
  exec "$BUILD_NODE" "$WORK/after-validation.cjs"
fi
exec "$BUILD_NODE" "\$@"
SH
chmod +x "$WORK/validation-node/node"
cat >"$WORK/archive-read-monitor.cjs" <<'JS'
const fs = require('fs'), path = require('path')
const mode = fs.readFileSync(path.join(__dirname, 'validation-mode'), 'utf8')
if (mode === 'limits') {
  const read = fs.readFileSync
  fs.readFileSync = function(file, ...args) {
    if ((typeof file === 'number' && file !== 0) || String(file).endsWith('.json.gz')) {
      fs.writeFileSync(path.join(__dirname, 'archive-was-read'), 'yes')
      throw Error('archive read before budget refusal')
    }
    return read.call(this, file, ...args)
  }
}
JS
cat >"$WORK/after-validation.cjs" <<'JS'
const fs = require('fs'), path = require('path'), { gzipSync, gunzipSync } = require('zlib')
const at = n => path.join(__dirname, n)
const mode = fs.readFileSync(at('validation-mode'), 'utf8')
const smoke = fs.readFileSync(at('validation-smoke'), 'utf8')
const countFile = at('validation-count')
const count = (fs.existsSync(countFile) ? Number(fs.readFileSync(countFile)) : 0) + 1
fs.writeFileSync(countFile, String(count))
;(async () => {
  if (mode.startsWith('exit-') && count === 1) {
    const { pid } = JSON.parse(fs.readFileSync(smoke + '/preview.json'))
    process.kill(pid, 'SIGTERM')
    for (let i = 0; i < 150; i++) {
      try { process.kill(pid, 0) } catch (e) { if (e.code === 'ESRCH') return; throw e }
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    throw Error('tracked stub did not exit before liveness sample')
  }
  if (mode.startsWith('late-state-') && !mode.includes('-untouched-') && count === 2) {
    const file = smoke + '/config/' + (mode.endsWith('-bak') ? 'session-state.json.bak' : 'session-state.json')
    if (mode.includes('-remove-')) fs.unlinkSync(file)
    else fs.writeFileSync(file, JSON.stringify({version:1,sessions:[]}) + (mode.includes('-change-') ? '  ' : ''))
  }
  if (mode === 'late-archive' && count === 2) {
    const file = smoke + '/config/archive/preview.json.gz'
    const record = JSON.parse(gunzipSync(fs.readFileSync(file)))
    record.saved.name = 'Changed after post-stop validation'
    fs.writeFileSync(file, gzipSync(JSON.stringify(record)))
  }
})().catch(e => { console.error(e); process.exitCode = 1 })
JS
validation_mode() {
  printf '%s' "$1" >"$WORK/validation-mode"
  printf '%s' "$2" >"$WORK/validation-smoke"
  rm -f "$WORK/validation-count" "$WORK/archive-was-read"
}
for mode in exit-valid exit-invalid; do
  STOP_MODE=history-on-stop; [ "$mode" != exit-invalid ] || STOP_MODE=invalid-state-on-stop
  PREVIEW_DAEMON_NODE_DIR="$WORK/validation-node" CLI="$(make_stub "$STOP_MODE")" pd start >"$WORK/stop-edit.out" 2>/dev/null
  EDIT_SMOKE="$(sed -n 's/^SMOKE=//p' "$WORK/stop-edit.out")"
  EDIT_PID="$(json "$EDIT_SMOKE/preview.json" pid)"
  node -e 'const fs=require("fs"),s=process.argv[1];fs.writeFileSync(s+"/config/session-state.json",JSON.stringify({version:1,sessions:[{cwd:s+"/fixture",history:[]}]}))' "$EDIT_SMOKE"
  validation_mode "$mode" "$EDIT_SMOKE"
  PREVIEW_DAEMON_NODE_DIR="$WORK/validation-node" pd restart "$EDIT_SMOKE" >/dev/null 2>"$WORK/stop-edit.err"; RC=$?
  if [ "$mode" = exit-valid ]; then
    if [ "$RC" -eq 0 ] && grep -q "pid $EDIT_PID is not running" "$WORK/stop-edit.err" && node -e 'const fs=require("fs"),s=process.argv[1];for(const n of ["session-state.json","session-state.json.bak"])if(JSON.parse(fs.readFileSync(s+"/config/"+n)).sessions[0].history[0].content!=="Saved at SIGTERM")process.exit(1)' "$EDIT_SMOKE"; then
      pass "restart preserves final primary and new backup when daemon exits before liveness sample"
    else fail "restart preserves final primary and new backup when daemon exits before liveness sample" "rc=$RC $(cat "$WORK/stop-edit.err")"; fi
  elif [ "$RC" -eq 2 ] && [ "$(json "$EDIT_SMOKE/preview.json" pid)" = "$EDIT_PID" ] && grep -q "pid $EDIT_PID is not running" "$WORK/stop-edit.err" && grep -q 'post-stop state validation failed' "$WORK/stop-edit.err"; then
    pass "restart refuses invalid final state when daemon exits before liveness sample"
  else fail "restart refuses invalid final state when daemon exits before liveness sample" "rc=$RC $(cat "$WORK/stop-edit.err")"; fi
  pd clean "$EDIT_SMOKE" >/dev/null 2>&1
done

PREVIEW_DAEMON_NODE_DIR="$WORK/validation-node" pd start >"$WORK/stop-edit.out" 2>/dev/null
EDIT_SMOKE="$(sed -n 's/^SMOKE=//p' "$WORK/stop-edit.out")"
EDIT_PID="$(json "$EDIT_SMOKE/preview.json" pid)"
mkdir "$EDIT_SMOKE/config/archive"
node -e 'const fs=require("fs"),z=require("zlib"),s=process.argv[1];fs.writeFileSync(s+"/config/archive/preview.json.gz",z.gzipSync(JSON.stringify({saved:{cwd:s+"/fixture",name:"Original"}})))' "$EDIT_SMOKE"
validation_mode late-archive "$EDIT_SMOKE"
PREVIEW_DAEMON_NODE_DIR="$WORK/validation-node" pd restart "$EDIT_SMOKE" >/dev/null 2>"$WORK/stop-edit.err"; RC=$?
if [ "$RC" -eq 2 ] && [ "$(json "$EDIT_SMOKE/preview.json" pid)" = "$EDIT_PID" ] && ! kill -0 "$EDIT_PID" 2>/dev/null && grep -q 'archive changed after validation' "$WORK/stop-edit.err"; then
  pass "restart still refuses archive changes after post-stop validation without launching"
else fail "restart still refuses archive changes after post-stop validation without launching" "rc=$RC $(cat "$WORK/stop-edit.err")"; fi
pd clean "$EDIT_SMOKE" >/dev/null 2>&1

# State bytes and absence join the archive snapshot; none are republished.
for file in main bak; do
  for change in untouched change appear remove; do
    PREVIEW_DAEMON_NODE_DIR="$WORK/validation-node" pd start >"$WORK/stop-edit.out" 2>/dev/null
    EDIT_SMOKE="$(sed -n 's/^SMOKE=//p' "$WORK/stop-edit.out")"
    EDIT_PID="$(json "$EDIT_SMOKE/preview.json" pid)"
    STATE_FILE="$EDIT_SMOKE/config/session-state.json"
    [ "$file" != bak ] || STATE_FILE="$STATE_FILE.bak"
    if [ "$change" != appear ]; then
      printf ' {"version":1,"sessions":[]}\n' >"$STATE_FILE"
    fi
    cp "$STATE_FILE" "$WORK/state-before" 2>/dev/null || true
    validation_mode "late-state-$change-$file" "$EDIT_SMOKE"
    PREVIEW_DAEMON_NODE_DIR="$WORK/validation-node" pd restart "$EDIT_SMOKE" >"$WORK/stop-edit.out" 2>"$WORK/stop-edit.err"; RC=$?
    if [ "$change" = untouched ]; then
      if [ "$RC" -eq 0 ] && cmp -s "$STATE_FILE" "$WORK/state-before"; then
        pass "restart accepts untouched $file bytes without rewriting"
      else fail "restart accepts untouched $file bytes without rewriting" "rc=$RC $(cat "$WORK/stop-edit.err")"; fi
    elif [ "$RC" -eq 2 ] && [ "$(json "$EDIT_SMOKE/preview.json" pid)" = "$EDIT_PID" ] && ! kill -0 "$EDIT_PID" 2>/dev/null && grep -q 'state changed after validation' "$WORK/stop-edit.err"; then
      pass "restart refuses $file $change after validation without launching"
    else fail "restart refuses $file $change after validation without launching" "rc=$RC $(cat "$WORK/stop-edit.err")"; fi
    pd clean "$EDIT_SMOKE" >/dev/null 2>&1
  done
done

# Sparse files exercise compressed budgets without allocating hundreds of MiB.
# The preload records any archive read, so refusal must happen BEFORE reading.
PREVIEW_DAEMON_NODE_DIR="$WORK/validation-node" pd start >"$WORK/stop-edit.out" 2>/dev/null
EDIT_SMOKE="$(sed -n 's/^SMOKE=//p' "$WORK/stop-edit.out")"
EDIT_PID="$(json "$EDIT_SMOKE/preview.json" pid)"
mkdir "$EDIT_SMOKE/config/archive"
node -e 'const fs=require("fs"),z=require("zlib"),s=process.argv[1];fs.writeFileSync(s+"/config/archive/preview.json.gz",z.gzipSync(JSON.stringify({saved:{cwd:s+"/fixture"}})))' "$EDIT_SMOKE"
validation_mode limits "$EDIT_SMOKE"
PREVIEW_DAEMON_NODE_DIR="$WORK/validation-node" pd restart "$EDIT_SMOKE" >/dev/null 2>"$WORK/stop-edit.err"; RC=$?
if [ "$RC" -eq 2 ] && [ -e "$WORK/archive-was-read" ] && grep -q 'archive read before budget refusal' "$WORK/stop-edit.err"; then
  pass "archive read monitor detects a real compressed read as a positive control"
else fail "archive read monitor detects a real compressed read as a positive control" "rc=$RC $(cat "$WORK/stop-edit.err")"; fi
rm -rf "$EDIT_SMOKE/config/archive"
for limit in file aggregate records; do
  mkdir -p "$EDIT_SMOKE/config/archive"
  node -e '
    const fs=require("fs"),[s,mode]=process.argv.slice(1),dir=s+"/config/archive/"
    const count=mode==="records"?2001:mode==="aggregate"?9:1
    for(let i=0;i<count;i++){
      const f=dir+String(i).padStart(4,"0")+".json.gz"
      fs.writeFileSync(f,"")
      if(mode!=="records")fs.truncateSync(f,32*1024*1024+(mode==="file"?1:0))
    }' "$EDIT_SMOKE" "$limit"
  validation_mode limits "$EDIT_SMOKE"
  PREVIEW_DAEMON_NODE_DIR="$WORK/validation-node" pd restart "$EDIT_SMOKE" >/dev/null 2>"$WORK/stop-edit.err"; RC=$?
  case "$limit" in
    file) OVERFLOW=0000; MESSAGE='32 MiB per-file limit' ;;
    aggregate) OVERFLOW=0008; MESSAGE='256 MiB aggregate limit' ;;
    records) OVERFLOW=2000; MESSAGE='record count exceeds 2000' ;;
  esac
  if [ "$RC" -eq 2 ] && [ ! -e "$WORK/archive-was-read" ] && grep -qF "$EDIT_SMOKE/config/archive/$OVERFLOW.json.gz" "$WORK/stop-edit.err" && grep -qF "$MESSAGE" "$WORK/stop-edit.err"; then
    pass "archive $limit limit refuses naming overflow file without reading compressed bytes"
  else fail "archive $limit limit refuses naming overflow file without reading compressed bytes" "rc=$RC $(cat "$WORK/stop-edit.err")"; fi
  rm -rf "$EDIT_SMOKE/config/archive"
done
kill -0 "$EDIT_PID" 2>/dev/null && pass "archive budget refusals leave the original daemon running" || fail "archive budget refusals leave the original daemon running"
pd clean "$EDIT_SMOKE" >/dev/null 2>&1

# Real provider turn and persistence, behind the harness stub HTTP transport.
SESSION_STUB="$(make_stub real-sessions)"
CLI="$SESSION_STUB" pd start --stub-acp >"$WORK/session-smoke.out" 2>"$WORK/session-smoke.err"; RC=$?
SESSION_SMOKE="$(sed -n 's/^SMOKE=//p' "$WORK/session-smoke.out")"
if [ "$RC" -ne 0 ]; then fail "real ACP session smoke starts" "$(cat "$WORK/session-smoke.err")"; exit 1; fi
SESSION_URL="$(pd url "$SESSION_SMOKE")"
if curl -fsS --max-time 15 "$SESSION_URL/create" >"$WORK/session-created.json" && curl -fsS --max-time 15 "$SESSION_URL/turn" >/dev/null; then
  pass "preview creates a real ACP stub-provider session and sends a turn"
else fail "preview creates a real ACP stub-provider session and sends a turn"; fi
pd stop "$SESSION_SMOKE" >/dev/null 2>&1
CLI="$SESSION_STUB" pd restart "$SESSION_SMOKE" >"$WORK/session-smoke.out" 2>"$WORK/session-smoke.err"; RC=$?
SESSION_URL="$(pd url "$SESSION_SMOKE")"
if [ "$RC" -eq 0 ] && curl -fsS --max-time 15 "$SESSION_URL/history" | node -e 'let s="";process.stdin.on("data",b=>s+=b).on("end",()=>{if(!JSON.parse(s).some(e=>e.content?.includes("Hello world")))process.exit(1)})'; then
  pass "preview restarts after a real ACP turn and restores its history"
else fail "preview restarts after a real ACP turn and restores its history" "rc=$RC $(cat "$WORK/session-smoke.err")"; fi
curl -fsS --max-time 15 "$SESSION_URL/archive" >"$WORK/session-archive.json"
pd stop "$SESSION_SMOKE" >/dev/null 2>&1
CLI="$SESSION_STUB" pd restart "$SESSION_SMOKE" >"$WORK/session-smoke.out" 2>"$WORK/session-smoke.err"; RC=$?
SESSION_URL="$(pd url "$SESSION_SMOKE")"
if [ "$RC" -eq 0 ] && curl -fsS --max-time 15 "$SESSION_URL/restore" >"$WORK/session-restored.json"; then
  pass "valid real archive is kept and restorable through SessionManager after restart"
else fail "valid real archive is kept and restorable through SessionManager after restart" "rc=$RC $(cat "$WORK/session-smoke.err")"; fi
pd clean "$SESSION_SMOKE" >/dev/null 2>&1

for mode in replace-on-stop symlink-on-stop; do
  CLI="$(make_stub "$mode")" pd start >"$WORK/stop-edit.out" 2>/dev/null
  EDIT_SMOKE="$(sed -n 's/^SMOKE=//p' "$WORK/stop-edit.out")"
  EDIT_PID="$(json "$EDIT_SMOKE/preview.json" pid)"
  pd restart "$EDIT_SMOKE" >/dev/null 2>"$WORK/stop-edit.err"; RC=$?
  if [ "$RC" -eq 2 ] && [ "$(json "$EDIT_SMOKE/preview.json" pid)" = "$EDIT_PID" ] && ! kill -0 "$EDIT_PID" 2>/dev/null; then
    pass "restart aborts without launching after $mode changes the checked tree"
  else fail "restart aborts without launching after $mode changes the checked tree" "rc=$RC $(cat "$WORK/stop-edit.err")"; fi
  if [ "$mode" = replace-on-stop ]; then rm -rf "$EDIT_SMOKE"; mv "$EDIT_SMOKE.held" "$EDIT_SMOKE"
  else rm "$EDIT_SMOKE/home/escape"; fi
  pd clean "$EDIT_SMOKE" >/dev/null 2>&1
done

# Exercise the ACTUAL exit/interrupt cleanup with a corrupted preview.json and
# a live stub. Its independent ledger must be sufficient to terminate the stub.
for interrupted_kind in daemon listener; do
INT_WORK="$WORK/interrupted-harness-$interrupted_kind"; mkdir -p "$INT_WORK/stubs" "$INT_WORK/config"
cp "$STUB_OK" "$INT_WORK/stubs/stub.js"
cp "$WORK/stubs/register.js" "$INT_WORK/stubs/register.js"
printf '{"port":0,"host":"127.0.0.1"}' >"$INT_WORK/config/config.json"
{
  echo '#!/usr/bin/env bash'
  declare -f tracked_helper terminate_tracked cleanup
  cat <<'SH'
WORK="$1"
trap cleanup EXIT
trap 'exit 143' TERM
if [ "$3" = daemon ]; then
  CHROXY_CONFIG_DIR="$WORK/config" node "$WORK/stubs/stub.js" start -c "$WORK/config/config.json" >"$WORK/log" 2>&1 &
else
  tracked_helper node -e 'require("net").createServer().listen(0,"127.0.0.1",()=>console.log("listening"))' >"$WORK/log" 2>&1 &
fi
pid=$!
# Deliberately interrupt BEFORE the parent registers this PID. The child has
# already started real work and must be recoverable from its own registration.
for _ in $(seq 1 50); do [ -s "$WORK/log" ] && break; sleep 0.1; done
printf '%s\n' "$pid" >"$2"
printf '{"pid":1}' >"$WORK/preview.json"
kill -TERM $$
SH
} >"$WORK/interrupt-harness.sh"
bash "$WORK/interrupt-harness.sh" "$INT_WORK" "$WORK/interrupted.pid" "$interrupted_kind"; RC=$?
INT_PID="$(cat "$WORK/interrupted.pid")"
if [ "$RC" -eq 143 ] && ! kill -0 "$INT_PID" 2>/dev/null && [ ! -d "$INT_WORK" ]; then
  pass "interrupt cleanup terminates the $interrupted_kind despite a corrupted preview PID before removing its workspace"
else fail "interrupt cleanup terminates the $interrupted_kind despite a corrupted preview PID before removing its workspace" "rc=$RC pid=$INT_PID"; fi
done
LATE_WORK="$WORK/late-registration"; mkdir -p "$LATE_WORK/stubs"
cp "$WORK/stubs/register.js" "$LATE_WORK/stubs/register.js"
cat >"$LATE_WORK/stubs/late.js" <<'JS'
const fs=require('fs'), path=require('path')
// Wait until cleanup closes registration, then register from already loaded code.
const register=require('./register.js')
fs.writeFileSync(path.resolve(__dirname,'../loaded'),String(process.pid))
const poll=setInterval(()=>{
  const root=path.resolve(__dirname,'..')
  if(fs.existsSync(root+'/.closing') || !fs.existsSync(root)) {
    clearInterval(poll)
    register()
    fs.writeFileSync(root+'/ESCAPED','late stub reached work')
    setInterval(()=>{},1000)
  }
},5)
JS
node "$LATE_WORK/stubs/late.js" >"$WORK/late-registration.log" 2>&1 &
LATE_PID=$!; track_pid "$LATE_PID"
for _ in $(seq 1 50); do [ -s "$LATE_WORK/loaded" ] && break; sleep 0.1; done
( WORK="$LATE_WORK"; cleanup ); RC=$?
wait "$LATE_PID" 2>/dev/null
[ "$RC" -eq 0 ] && ! kill -0 "$LATE_PID" 2>/dev/null && [ ! -d "$LATE_WORK" ] && [ ! -d "$LATE_WORK.retired" ] \
  && pass "cleanup cannot lose a stub registering after teardown begins" || fail "cleanup cannot lose a stub registering after teardown begins" "rc=$RC pid=$LATE_PID"
CLOSED_WORK="$WORK/closed-helper"; mkdir -p "$CLOSED_WORK/stubs"
cp "$WORK/stubs/register.js" "$CLOSED_WORK/stubs/register.js"; touch "$CLOSED_WORK/.closing"
(
  WORK="$CLOSED_WORK"
  tracked_helper bash -c 'touch "$1/ESCAPED"; sleep 300' _ "$WORK" &
  wrapper=$!
  wait "$wrapper"
); RC=$?
[ "$RC" -eq 75 ] && [ ! -e "$CLOSED_WORK/ESCAPED" ] && pass "helper bootstrap refuses work after cleanup closes registration" || fail "helper bootstrap refuses work after cleanup closes registration" "rc=$RC"
# A reused PID must be ignored by that same cleanup implementation.
tracked_helper sleep 300 & REUSED_PID=$!; track_pid "$REUSED_PID"
(
  WORK="$WORK/reused-pid-cleanup"; mkdir "$WORK"
  printf '{"pid":%s,"started":"Mon Jan 1 00:00:00 2001"}\n' "$REUSED_PID" >"$WORK/stub-pids"
  terminate_tracked
); RC=$?
[ "$RC" -eq 0 ] && kill -0 "$REUSED_PID" 2>/dev/null && pass "harness cleanup verifies process start time before signalling" || fail "harness cleanup verifies process start time before signalling"
kill "$REUSED_PID"; wait "$REUSED_PID" 2>/dev/null

# =========================================================================
# 4. clean
# =========================================================================
pd clean "$SMOKE" >/dev/null 2>&1; RC=$?
[ "$RC" -eq 0 ] && [ ! -e "$SMOKE" ] && [ ! -e "$CREATION" ] && pass "clean removes \$SMOKE (it holds the token)" || fail "clean removes \$SMOKE (it holds the token)" "rc=$RC exists=$([ -e "$SMOKE" ] && echo y || echo n)"

# clean on a running daemon stops it first.
OUT="$(pd start 2>/dev/null)"; S2="$(printf '%s\n' "$OUT" | sed -n 's/^SMOKE=//p')"; P2="$(json "$S2/preview.json" pid)"
pd clean "$S2" >/dev/null 2>&1; RC=$?
if [ "$RC" -eq 0 ] && [ ! -e "$S2" ] && ! kill -0 "$P2" 2>/dev/null; then pass "clean stops a running daemon, then removes \$SMOKE"; else fail "clean stops a running daemon, then removes \$SMOKE" "rc=$RC"; fi

# clean refuses a dir it did not create (unmarked name, and marked name without the record).
# It carries a preview.json and config/ on purpose: the NAME guard must fire on
# its own, not be masked by the record guard behind it.
mkdir -p "$WORK/precious/config" && echo keep >"$WORK/precious/canary" && echo '{}' >"$WORK/precious/preview.json"
pd clean "$WORK/precious" >/dev/null 2>&1; RC=$?
[ "$RC" -eq 4 ] && [ -f "$WORK/precious/canary" ] && pass "clean refuses a directory without the chroxy-smoke. name" || fail "clean refuses a directory without the chroxy-smoke. name" "rc=$RC"
mkdir -p "$HOME_T/chroxy-previews/chroxy-smoke.forged" && echo keep >"$HOME_T/chroxy-previews/chroxy-smoke.forged/canary"
pd clean "$HOME_T/chroxy-previews/chroxy-smoke.forged" >/dev/null 2>&1; RC=$?
[ "$RC" -eq 4 ] && [ -f "$HOME_T/chroxy-previews/chroxy-smoke.forged/canary" ] && pass "clean refuses a marked name that has no preview.json/config" || fail "clean refuses a marked name that has no preview.json/config" "rc=$RC"
rm -rf "$HOME_T/chroxy-previews/chroxy-smoke.forged"

# =========================================================================
# 5. --expect-head
# =========================================================================
BEFORE="$(count_smoke_dirs)"
pd start --expect-head deadbeefdeadbeef >/dev/null 2>"$WORK/eh.err"; RC=$?
[ "$RC" -eq 3 ] && pass "--expect-head refuses a mismatching head (exit 3)" || fail "--expect-head refuses a mismatching head (exit 3)" "rc=$RC $(cat "$WORK/eh.err")"
[ "$(count_smoke_dirs)" = "$BEFORE" ] && pass "a refused --expect-head created no scratch dir and launched nothing" || fail "a refused --expect-head created no scratch dir and launched nothing"
# The match and dirty cases run the script from a COPY inside a throwaway git
# repo, so they do not depend on whether this working tree happens to be clean.
EH="$WORK/ehrepo"
mkdir -p "$EH/scripts" && cp "$PD" "$EH/scripts/preview-daemon.sh" && echo base >"$EH/tracked.txt"
copy_runtime_driver "$EH"
( cd "$EH" && git init -q . && git add . \
  && git -c user.name=t -c user.email=t@t -c commit.gpgsign=false commit -q --no-verify -m base ) >/dev/null 2>&1
EH_HEAD="$(git -C "$EH" rev-parse HEAD)"
pd_eh() { env HOME="$HOME_T" PREVIEW_DAEMON_SKIP_BUILD=1 PREVIEW_DAEMON_CLI="$STUB_OK" bash "$EH/scripts/preview-daemon.sh" "$@"; }
OUT="$(pd_eh start --expect-head "${EH_HEAD:0:12}" 2>/dev/null)"; RC=$?
S3="$(printf '%s\n' "$OUT" | sed -n 's/^SMOKE=//p')"
[ "$RC" -eq 0 ] && [ -d "$S3" ] && pass "--expect-head accepts the matching head (abbreviated) on a clean tree" || fail "--expect-head accepts the matching head (abbreviated) on a clean tree" "rc=$RC"
pd_eh restart "$S3" --expect-head "${EH_HEAD:0:12}" >/dev/null 2>&1; RC=$?
[ "$RC" -eq 0 ] && pass "restart accepts --expect-head on a clean matching tree" || fail "restart accepts --expect-head on a clean matching tree" "rc=$RC"
echo changed >"$EH/tracked.txt"
pd_eh restart "$S3" --expect-head "${EH_HEAD:0:12}" >/dev/null 2>&1; RC=$?
[ "$RC" -eq 3 ] && pass "restart refuses --expect-head on a dirty tree" || fail "restart refuses --expect-head on a dirty tree" "rc=$RC"
[ -n "$S3" ] && pd_eh clean "$S3" >/dev/null 2>&1
echo changed >"$EH/tracked.txt"
BEFORE="$(count_smoke_dirs)"
pd_eh start --expect-head "${EH_HEAD:0:12}" >/dev/null 2>"$WORK/dirty.err"; RC=$?
[ "$RC" -eq 3 ] && grep -q "tracked modifications" "$WORK/dirty.err" && [ "$(count_smoke_dirs)" = "$BEFORE" ] \
  && pass "--expect-head refuses a matching head on a dirty tree (exit 3, nothing created)" \
  || fail "--expect-head refuses a matching head on a dirty tree (exit 3, nothing created)" "rc=$RC $(cat "$WORK/dirty.err")"

# =========================================================================
# 6. start refuses / fails closed
# =========================================================================
BEFORE="$(count_smoke_dirs)"
PREVIEW_DAEMON_PORT=8765 pd start >/dev/null 2>&1; RC=$?
[ "$RC" -eq 2 ] && [ "$(count_smoke_dirs)" = "$BEFORE" ] && pass "start refuses port 8765 before creating anything" || fail "start refuses port 8765 before creating anything" "rc=$RC"
tracked_helper node -e 'const s=require("net").createServer();s.listen(0,"127.0.0.1",()=>{console.log(s.address().port)})' >"$WORK/busy.port" &
LISTENER_PID=$!
track_pid "$LISTENER_PID"
for _ in $(seq 1 50); do [ -s "$WORK/busy.port" ] && break; sleep 0.1; done
BUSY="$(cat "$WORK/busy.port")"
PREVIEW_DAEMON_PORT="$BUSY" pd start >/dev/null 2>&1; RC=$?
[ "$RC" -eq 2 ] && [ "$(count_smoke_dirs)" = "$BEFORE" ] && pass "start refuses a port that already has a listener" || fail "start refuses a port that already has a listener" "rc=$RC"
kill "$LISTENER_PID" 2>/dev/null; LISTENER_PID=''
PREVIEW_DAEMON_PARENT="$WORK/outside" pd start >/dev/null 2>&1; RC=$?
[ "$RC" -eq 2 ] && pass "start refuses a scratch parent outside \$HOME" || fail "start refuses a scratch parent outside \$HOME" "rc=$RC"

HEALTH_TIMEOUT=abc pd start >/dev/null 2>&1; RC=$?
[ "$RC" -eq 2 ] && [ "$(count_smoke_dirs)" = "$BEFORE" ] && pass "a non-numeric health timeout is refused before anything is launched" || fail "a non-numeric health timeout is refused before anything is launched" "rc=$RC"

# Preflight: a missing lsof must be a loud refusal, never "port free".
mkdir -p "$WORK/nolsof"
for t in dirname curl git ps; do ln -sf "$(command -v "$t")" "$WORK/nolsof/$t"; done
env -i HOME="$HOME_T" PATH="$WORK/nolsof" /bin/bash "$PD" start >"$WORK/nolsof.out" 2>&1; RC=$?
[ "$RC" -ne 0 ] && grep -q "lsof" "$WORK/nolsof.out" && pass "a missing lsof is refused with a clear error" || fail "a missing lsof is refused with a clear error" "rc=$RC $(cat "$WORK/nolsof.out")"
[ "$(count_smoke_dirs)" = "$BEFORE" ] && pass "the missing-lsof refusal created no scratch dir" || fail "the missing-lsof refusal created no scratch dir"

# Trap: killing a start that is waiting on /health removes the dir and the daemon.
tracked_helper env HOME="$HOME_T" PREVIEW_DAEMON_SKIP_BUILD=1 PREVIEW_DAEMON_CLI="$STUB_NOHEALTH" PREVIEW_DAEMON_HEALTH_TIMEOUT=60 bash "$PD" start >/dev/null 2>&1 &
SP=$!; SPAWNED+=("$SP")
track_pid "$SP"
for _ in $(seq 1 100); do ls "$HOME_T"/chroxy-previews/chroxy-smoke.*/config/stub-argv.json >/dev/null 2>&1 && break; sleep 0.1; done
STUB_PID="$(node -e 'const fs=require("fs"),r=fs.readFileSync(process.argv[1],"utf8").trim().split("\n").map(JSON.parse);console.log(r[r.length-1].pid)' "$WORK/stub-pids")"
kill -TERM "$SP" 2>/dev/null; wait "$SP" 2>/dev/null; RC=$?; untrack "$SP"
[ "$RC" -eq 143 ] && pass "an interrupted start exits 143" || fail "an interrupted start exits 143" "rc=$RC"
[ "$(count_smoke_dirs)" = "$BEFORE" ] && pass "an interrupted start removes the scratch dir (the token)" || fail "an interrupted start removes the scratch dir (the token)"
[ -n "$STUB_PID" ] && ! kill -0 "$STUB_PID" 2>/dev/null && pass "an interrupted start kills the daemon it launched" || fail "an interrupted start kills the daemon it launched" "stub=$STUB_PID"

# clean's parent guard: a well-formed smoke dir outside the previews root is refused.
mkdir -p "$WORK/elsewhere/chroxy-smoke.zzzzzz/config" && echo '{"pid":1}' >"$WORK/elsewhere/chroxy-smoke.zzzzzz/preview.json"
pd clean "$WORK/elsewhere/chroxy-smoke.zzzzzz" >/dev/null 2>&1; RC=$?
[ "$RC" -eq 4 ] && [ -d "$WORK/elsewhere/chroxy-smoke.zzzzzz" ] && pass "clean refuses a smoke-shaped dir that is not directly under the previews root" || fail "clean refuses a smoke-shaped dir that is not directly under the previews root" "rc=$RC"

# A planted gh/claude in the CALLER's node dir must not be reachable.
mkdir -p "$WORK/fakenode"
RN="$(dirname "$(command -v node)")"; [[ "$("$RN/node" -v)" == v22.* ]] || RN=/opt/homebrew/opt/node@22/bin
ln -sf "$RN/node" "$WORK/fakenode/node"
printf '#!/bin/sh\ntouch "%s/gh-ran"\n' "$WORK" >"$WORK/fakenode/gh"; chmod +x "$WORK/fakenode/gh"
OUT="$(PREVIEW_DAEMON_NODE_DIR="$WORK/fakenode" pd start 2>/dev/null)"; S4="$(printf '%s\n' "$OUT" | sed -n 's/^SMOKE=//p')"
ok "a planted gh in the caller's node dir is not on the daemon's PATH" "PATH: $(node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).PATH)' "$S4/config/stub-env.json" 2>&1)" -- \
  node -e 'const p=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).PATH;if(p.split(":").includes(process.argv[2]))process.exit(1)' "$S4/config/stub-env.json" "$WORK/fakenode"
[ -n "$S4" ] && PREVIEW_DAEMON_NODE_DIR="$WORK/fakenode" pd clean "$S4" >/dev/null 2>&1

# Ambient GIT_* (as under a git hook or `rebase -x`) must not aim the fixture
# git calls at the caller's repo.
CALLER="$WORK/callerrepo"
mkdir -p "$CALLER" && ( cd "$CALLER" && git init -q . && echo c >c.txt && git add c.txt \
  && git -c user.name=t -c user.email=t@t -c commit.gpgsign=false commit -q --no-verify -m caller ) >/dev/null 2>&1
snap() { git --git-dir="$CALLER/.git" rev-list --all --count; git --git-dir="$CALLER/.git" count-objects; git --git-dir="$CALLER/.git" rev-parse HEAD; cksum <"$CALLER/.git/index"; }
SNAP_BEFORE="$(snap)"
OUT="$(GIT_DIR="$CALLER/.git" GIT_WORK_TREE="$CALLER" GIT_INDEX_FILE="$CALLER/.git/index" GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=user.name GIT_CONFIG_VALUE_0=intruder pd start 2>/dev/null)"; RC=$?
S5="$(printf '%s\n' "$OUT" | sed -n 's/^SMOKE=//p')"
[ "$(snap)" = "$SNAP_BEFORE" ] && pass "ambient GIT_DIR/GIT_WORK_TREE/GIT_INDEX_FILE leave the caller's repo untouched" || fail "ambient GIT_DIR/GIT_WORK_TREE/GIT_INDEX_FILE leave the caller's repo untouched" "caller repo changed (rc=$RC)"
[ "$RC" -eq 0 ] && [ "$(git -C "$S5/fixture" rev-list --count HEAD 2>/dev/null)" = 1 ] \
  && [ "$(git -C "$S5/fixture" log -1 --format=%an 2>/dev/null)" = preview ] && [ -f "$S5/fixture/README.md" ] \
  && pass "with ambient GIT_* set, the fixture is still its own correct one-commit repo" \
  || fail "with ambient GIT_* set, the fixture is still its own correct one-commit repo" "rc=$RC"
[ -n "$S5" ] && pd clean "$S5" >/dev/null 2>&1

CLI="$STUB_WRONGROOT" pd start >/dev/null 2>"$WORK/wr.err"; RC=$?
[ "$RC" -ne 0 ] && grep -q "Config/state root" "$WORK/wr.err" && pass "start fails when the log names a different config root" || fail "start fails when the log names a different config root" "rc=$RC $(cat "$WORK/wr.err")"
[ "$(count_smoke_dirs)" = "$BEFORE" ] && pass "a failed start leaves no scratch dir (and no token) behind" || fail "a failed start leaves no scratch dir (and no token) behind"
[ -z "$(pgrep -f "$WORK/stubs/stub-wrongroot.js" 2>/dev/null)" ] && pass "a failed start leaves no daemon running" || fail "a failed start leaves no daemon running"

CLI="$STUB_CHILD" pd start >/dev/null 2>"$WORK/ch.err"; RC=$?
[ "$RC" -ne 0 ] && grep -q "not the launched pid" "$WORK/ch.err" && pass "start fails when the listener PID is not the launched PID" || fail "start fails when the listener PID is not the launched PID" "rc=$RC $(cat "$WORK/ch.err")"
sleep 0.5
[ -z "$(pgrep -f "$WORK/stubs/stub-childlistener.js" 2>/dev/null)" ] && pass "the launched PID and its stray listener are gone after the failed start" || fail "the launched PID and its stray listener are gone after the failed start"

HEALTH_TIMEOUT=2 CLI="$STUB_NOHEALTH" pd start >/dev/null 2>"$WORK/nh.err"; RC=$?
[ "$RC" -ne 0 ] && grep -q "did not answer" "$WORK/nh.err" && pass "start times out (non-zero) when /health never answers" || fail "start times out (non-zero) when /health never answers" "rc=$RC $(cat "$WORK/nh.err")"
[ "$(count_smoke_dirs)" = "$BEFORE" ] && pass "a timed-out start cleans up its scratch dir" || fail "a timed-out start cleans up its scratch dir"

# =========================================================================
# 6b. --config-patch / --stub-provider (#9189)
# =========================================================================
cfg_get() { node -e 'let v=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));for(const k of process.argv[2].split("."))v=v?.[k];process.stdout.write(JSON.stringify(v===undefined?null:v))' "$1" "$2"; }
mode_of() { node -e 'process.stdout.write((require("fs").statSync(process.argv[1]).mode & 0o777).toString(8))' "$1"; }
PATCH_DIR="$WORK/patches"; mkdir -p "$PATCH_DIR"
printf '%s' '{"providers":{"anthropicCompatible":[{"id":"smoke-stub","label":"smoke-stub","baseUrl":"http://127.0.0.1:18470","defaultModel":"stub","models":["stub"]}]}}' >"$PATCH_DIR/ok.json"
BEFORE="$(count_smoke_dirs)"
OUT="$(pd start --config-patch "$PATCH_DIR/ok.json" 2>"$WORK/cp.err")"; RC=$?
SP="$(printf '%s\n' "$OUT" | sed -n 's/^SMOKE=//p')"; PCFG="$SP/config/config.json"
[ "$RC" -eq 0 ] && [ "$(cfg_get "$PCFG" providers.anthropicCompatible.0.id)" = '"smoke-stub"' ] && [ "$(cfg_get "$PCFG" providers.anthropicCompatible.0.models.0)" = '"stub"' ] \
  && pass "--config-patch: the provider entry lands in the scratch config.json" || fail "--config-patch: the provider entry lands in the scratch config.json" "rc=$RC $(cat "$WORK/cp.err")"
ok "--config-patch: the script's own keys survive the merge" "$(cat "$PCFG" 2>&1)" -- \
  node -e 'const c=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));if(c.host!=="127.0.0.1"||c.tunnel!=="none"||typeof c.apiToken!=="string"||c.apiToken.length<32||c.sessionCi.watch!==false||c.port!==JSON.parse(require("fs").readFileSync(process.argv[2],"utf8")).port)process.exit(1)' "$PCFG" "$SP/preview.json"
[ "$(mode_of "$PCFG")" = 600 ] && pass "--config-patch: the patched config.json stays mode 0600" || fail "--config-patch: the patched config.json stays mode 0600" "mode=$(mode_of "$PCFG")"
[ -n "$SP" ] && pd clean "$SP" >/dev/null 2>&1

for K in apiToken port host tunnel tunnelName cwd workspaceRoots sessionCi controlRoomRunnerIncludeGithub notifications \
  noAuth dangerouslySkipPermissions skipPermissions allowAutoPermissionMode externalUrl tunnelHostname mcpServers codexBinary repoMemoryBin controlRoomRoot totallyUnknownKey; do
  printf '{"providers":{},"%s":{"x":1}}' "$K" >"$PATCH_DIR/guard-$K.json"
  BEFORE="$(count_smoke_dirs)"
  pd start --config-patch "$PATCH_DIR/guard-$K.json" >/dev/null 2>"$WORK/g.err"; RC=$?
  [ "$RC" -eq 2 ] && grep -q "not in the allowlist" "$WORK/g.err" && grep -q "$K" "$WORK/g.err" && [ "$(count_smoke_dirs)" = "$BEFORE" ] && [ -z "$(pgrep -f "$WORK/stubs/stub-ok.js" 2>/dev/null)" ] \
    && pass "--config-patch refuses non-allowlisted key $K (exit 2, no scratch dir, nothing launched)" \
    || fail "--config-patch refuses non-allowlisted key $K (exit 2, no scratch dir, nothing launched)" "rc=$RC $(cat "$WORK/g.err")"
done

printf '{not json' >"$PATCH_DIR/bad.json"; printf '[1,2]' >"$PATCH_DIR/arr.json"
BEFORE="$(count_smoke_dirs)"
pd start --config-patch "$PATCH_DIR/bad.json" >/dev/null 2>"$WORK/b.err"; RC=$?
[ "$RC" -eq 2 ] && grep -q "not valid JSON" "$WORK/b.err" && [ "$(count_smoke_dirs)" = "$BEFORE" ] && pass "--config-patch rejects invalid JSON (exit 2, no scratch dir)" || fail "--config-patch rejects invalid JSON (exit 2, no scratch dir)" "rc=$RC $(cat "$WORK/b.err")"
pd start --config-patch "$PATCH_DIR/arr.json" >/dev/null 2>"$WORK/b.err"; RC=$?
[ "$RC" -eq 2 ] && grep -q "must be a JSON object" "$WORK/b.err" && [ "$(count_smoke_dirs)" = "$BEFORE" ] && pass "--config-patch rejects a non-object patch (exit 2, no scratch dir)" || fail "--config-patch rejects a non-object patch (exit 2, no scratch dir)" "rc=$RC $(cat "$WORK/b.err")"
pd start --config-patch "$PATCH_DIR/missing.json" >/dev/null 2>"$WORK/b.err"; RC=$?
[ "$RC" -eq 2 ] && grep -q "not found" "$WORK/b.err" && [ "$(count_smoke_dirs)" = "$BEFORE" ] && pass "--config-patch rejects a missing file (exit 2, no scratch dir)" || fail "--config-patch rejects a missing file (exit 2, no scratch dir)" "rc=$RC $(cat "$WORK/b.err")"

# Allowlisted keys are accepted; provider entries naming a binary/command/env are not.
printf '%s' '{"provider":"smoke-stub","model":"stub"}' >"$PATCH_DIR/allowed.json"
OUT="$(pd start --config-patch "$PATCH_DIR/allowed.json" 2>/dev/null)"; RC=$?
SP="$(printf '%s\n' "$OUT" | sed -n 's/^SMOKE=//p')"
[ "$RC" -eq 0 ] && [ "$(cfg_get "$SP/config/config.json" provider)" = '"smoke-stub"' ] && [ "$(cfg_get "$SP/config/config.json" model)" = '"stub"' ] \
  && pass "--config-patch accepts the allowlisted provider and model keys" || fail "--config-patch accepts the allowlisted provider and model keys" "rc=$RC"
[ -n "$SP" ] && pd clean "$SP" >/dev/null 2>&1
printf '%s' '{"providers":{"anthropicCompatible":[{"id":"a","label":"a","baseUrl":"http://127.0.0.1:1","defaultModel":"m","models":["m"],"pricing":{"input":1,"output":2},"contextWindow":1000}]}}' >"$PATCH_DIR/fields.json"
OUT="$(pd start --config-patch "$PATCH_DIR/fields.json" 2>/dev/null)"; RC=$?
SP="$(printf '%s\n' "$OUT" | sed -n 's/^SMOKE=//p')"
[ "$RC" -eq 0 ] && [ "$(cfg_get "$SP/config/config.json" providers.anthropicCompatible.0.contextWindow)" = 1000 ] && [ "$(cfg_get "$SP/config/config.json" providers.anthropicCompatible.0.pricing.output)" = 2 ] \
  && pass "--config-patch accepts every allowed provider entry field" || fail "--config-patch accepts every allowed provider entry field" "rc=$RC"
[ -n "$SP" ] && pd clean "$SP" >/dev/null 2>&1
# Each refusal body is paired with the cause it must name (a grep -E pattern), so a
# patch refused for an unrelated reason does not pass (#9193).
n=0
while IFS='|' read -r BODY CAUSE; do
  n=$((n + 1)); printf '%s' "$BODY" >"$PATCH_DIR/prov$n.json"
  BEFORE="$(count_smoke_dirs)"
  pd start --config-patch "$PATCH_DIR/prov$n.json" </dev/null >/dev/null 2>"$WORK/pv.err"; RC=$?
  [ "$RC" -eq 2 ] && grep -q "REFUSING" "$WORK/pv.err" && grep -Eq "$CAUSE" "$WORK/pv.err" && [ "$(count_smoke_dirs)" = "$BEFORE" ] \
    && pass "--config-patch refuses provider shape $n naming its cause (exit 2, no scratch dir)" || fail "--config-patch refuses provider shape $n naming its cause (exit 2, no scratch dir)" "rc=$RC want=$CAUSE got=$(cat "$WORK/pv.err")"
done <<'SHAPES'
{"providers":{"anthropicCompatible":[{"id":"x","command":"/bin/sh"}]}}|entry allowlist \(.*\): command$
{"providers":{"anthropicCompatible":[{"id":"x","apiKeyEnv":"SECRET"}]}}|entry allowlist \(.*\): apiKeyEnv$
{"providers":{"anthropicCompatible":[{"id":"x","credentialsKey":"k"}]}}|entry allowlist \(.*\): credentialsKey$
{"providers":{"anthropicCompatible":[{"id":"x","modelDiscovery":true}]}}|entry allowlist \(.*\): modelDiscovery$
{"providers":{"anthropicCompatible":[{"id":"x","surprise":1}]}}|entry allowlist \(.*\): surprise$
{"providers":{"acp":[{"id":"x"}]}}|may only contain anthropicCompatible, not: acp$
{"providers":["claude-sdk"]}|providers must be an object
{"providers":{"anthropicCompatible":["smoke"]}}|anthropicCompatible\[0\] must be an object
{"providers":{"anthropicCompatible":[null]}}|anthropicCompatible\[0\] must be an object
{"providers":{"anthropicCompatible":[["x"]]}}|anthropicCompatible\[0\] must be an object
SHAPES

OUT="$(pd start --stub-provider 18471 2>"$WORK/sp.err")"; RC=$?
SP="$(printf '%s\n' "$OUT" | sed -n 's/^SMOKE=//p')"; PCFG="$SP/config/config.json"
[ "$RC" -eq 0 ] && [ "$(cfg_get "$PCFG" providers.anthropicCompatible.0.baseUrl)" = '"http://127.0.0.1:18471"' ] && [ "$(cfg_get "$PCFG" providers.anthropicCompatible.0.id)" = '"smoke-stub"' ] \
  && pass "--stub-provider registers a keyless smoke-stub anthropicCompatible entry" || fail "--stub-provider registers a keyless smoke-stub anthropicCompatible entry" "rc=$RC $(cat "$WORK/sp.err")"
[ "$(mode_of "$PCFG")" = 600 ] && pass "--stub-provider: the config.json stays mode 0600" || fail "--stub-provider: the config.json stays mode 0600" "mode=$(mode_of "$PCFG")"
[ -n "$SP" ] && pd clean "$SP" >/dev/null 2>&1
BEFORE="$(count_smoke_dirs)"
pd start --stub-provider notaport >/dev/null 2>"$WORK/sp.err"; RC=$?
[ "$RC" -eq 2 ] && [ "$(count_smoke_dirs)" = "$BEFORE" ] && pass "--stub-provider rejects a non-numeric port (exit 2, no scratch dir)" || fail "--stub-provider rejects a non-numeric port (exit 2, no scratch dir)" "rc=$RC"
printf '%s' '{"providers":{"anthropicCompatible":[{"id":"other","baseUrl":"http://127.0.0.1:1","models":["m"]}]}}' >"$PATCH_DIR/other.json"
OUT="$(pd start --config-patch "$PATCH_DIR/other.json" --stub-provider 18472 2>/dev/null)"
SP="$(printf '%s\n' "$OUT" | sed -n 's/^SMOKE=//p')"
[ "$(cfg_get "$SP/config/config.json" providers.anthropicCompatible.length)" = 2 ] && [ "$(cfg_get "$SP/config/config.json" providers.anthropicCompatible.1.id)" = '"smoke-stub"' ] \
  && pass "--stub-provider appends after the --config-patch providers" || fail "--stub-provider appends after the --config-patch providers"
[ -n "$SP" ] && pd clean "$SP" >/dev/null 2>&1

# --- --stub-acp (#9345): a keyless ACP stub that queues mid-turn input ---------
ACP_FIX="$REPO_ROOT/packages/server/tests/fixtures/fake-acp-agent.js"
OUT="$(pd start --stub-acp 2>"$WORK/acp.err")"; RC=$?
SP="$(printf '%s\n' "$OUT" | sed -n 's/^SMOKE=//p')"; ACFG="$SP/config/config.json"
node -e '
  const { isAbsolute, basename } = require("path"), fs = require("fs")
  const [, f, fix] = process.argv
  const l = JSON.parse(fs.readFileSync(f, "utf8")).providers.acp
  const e = l[0]
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
  const ok = l.length === 1 && same(Object.keys(e).sort(), ["args", "command", "id", "label"])
    && e.id === "smoke-acp" && e.label === "Smoke ACP stub"
    && isAbsolute(e.command) && basename(e.command) === "node" && fs.statSync(e.command).isFile()
    && same(e.args, [fix]) && isAbsolute(e.args[0]) && fs.existsSync(e.args[0])
  process.exit(ok ? 0 : 1)' "$ACFG" "$ACP_FIX" 2>"$WORK/acp.cmp"; CRC=$?
[ "$RC" -eq 0 ] && [ "$CRC" -eq 0 ] && pass "--stub-acp writes exactly one smoke-acp entry: absolute node, existing absolute fixture, no env" \
  || fail "--stub-acp writes exactly one smoke-acp entry: absolute node, existing absolute fixture, no env" "rc=$RC $(cat "$WORK/acp.err" "$WORK/acp.cmp") $(cat "$ACFG" 2>&1)"
[ "$(mode_of "$ACFG")" = 600 ] && pass "--stub-acp: the config.json stays mode 0600" || fail "--stub-acp: the config.json stays mode 0600" "mode=$(mode_of "$ACFG")"
[ "$(cfg_get "$ACFG" provider)" = null ] && pass "--stub-acp registers but does not select the provider (no default provider set)" || fail "--stub-acp registers but does not select the provider (no default provider set)" "$(cfg_get "$ACFG" provider)"
[ -n "$SP" ] && pd clean "$SP" >/dev/null 2>&1

OUT="$(pd start --config-patch "$PATCH_DIR/other.json" --stub-provider 18473 --stub-acp 2>"$WORK/acp.err")"; RC=$?
SP="$(printf '%s\n' "$OUT" | sed -n 's/^SMOKE=//p')"; ACFG="$SP/config/config.json"
[ "$RC" -eq 0 ] && [ "$(cfg_get "$ACFG" providers.anthropicCompatible.length)" = 2 ] \
  && [ "$(cfg_get "$ACFG" providers.anthropicCompatible.0.id)" = '"other"' ] && [ "$(cfg_get "$ACFG" providers.anthropicCompatible.1.id)" = '"smoke-stub"' ] \
  && [ "$(cfg_get "$ACFG" providers.acp.length)" = 1 ] && [ "$(cfg_get "$ACFG" providers.acp.0.id)" = '"smoke-acp"' ] \
  && pass "--stub-acp coexists with --config-patch providers and --stub-provider" || fail "--stub-acp coexists with --config-patch providers and --stub-provider" "rc=$RC $(cat "$WORK/acp.err") $(cat "$ACFG" 2>&1)"
mkdir -m 700 "$SP/fixture/subdir"
node -e 'const fs=require("fs"),s=process.argv[1];fs.writeFileSync(s+"/config/session-state.json",JSON.stringify({version:1,sessions:[
  {cwd:s+"/fixture",provider:"smoke-acp",permissionMode:"plan"},
  {cwd:s+"/fixture/subdir",provider:"smoke-stub",permissionMode:"acceptEdits"}]}))' "$SP"
echo >>"$SP/config/session-state.json"
cp "$SP/config/session-state.json" "$WORK/provider-state.json"
pd restart "$SP" >/dev/null 2>"$WORK/acp.err"; RC=$?
[ "$RC" -eq 0 ] && [ "$(cfg_get "$ACFG" providers.anthropicCompatible.length)" = 2 ] && [ "$(cfg_get "$ACFG" providers.acp.length)" = 1 ] \
  && cmp -s "$SP/config/session-state.json" "$WORK/provider-state.json" \
  && pass "restart revalidates and preserves keyless HTTP and exact ACP fixture providers" \
  || fail "restart revalidates and preserves keyless HTTP and exact ACP fixture providers" "rc=$RC $(cat "$WORK/acp.err")"
node -e 'const fs=require("fs"),f=process.argv[1],c=JSON.parse(fs.readFileSync(f));c.providers.acp[0].command="/bin/sh";fs.writeFileSync(f,JSON.stringify(c))' "$ACFG"
pd restart "$SP" >/dev/null 2>&1; RC=$?
[ "$RC" -eq 2 ] && pass "restart refuses a changed ACP fixture command" || fail "restart refuses a changed ACP fixture command" "rc=$RC"
[ -n "$SP" ] && pd clean "$SP" >/dev/null 2>&1

printf '%s' '{"provider":"smoke-acp"}' >"$PATCH_DIR/sel.json"
OUT="$(pd start --config-patch "$PATCH_DIR/sel.json" --stub-acp 2>"$WORK/acp.err")"; RC=$?
SP="$(printf '%s\n' "$OUT" | sed -n 's/^SMOKE=//p')"; ACFG="$SP/config/config.json"
[ "$RC" -eq 0 ] && [ "$(cfg_get "$ACFG" provider)" = '"smoke-acp"' ] && [ "$(cfg_get "$ACFG" providers.acp.0.id)" = '"smoke-acp"' ] \
  && pass "--stub-acp with a provider patch selects smoke-acp explicitly" || fail "--stub-acp with a provider patch selects smoke-acp explicitly" "rc=$RC $(cat "$WORK/acp.err")"
[ -n "$SP" ] && pd clean "$SP" >/dev/null 2>&1

OUT="$(pd start 2>/dev/null)"; SP="$(printf '%s\n' "$OUT" | sed -n 's/^SMOKE=//p')"
[ "$(cfg_get "$SP/config/config.json" providers)" = null ] && pass "without --stub-acp no providers.acp entry is registered" || fail "without --stub-acp no providers.acp entry is registered" "$(cfg_get "$SP/config/config.json" providers)"
[ -n "$SP" ] && pd clean "$SP" >/dev/null 2>&1

# A checkout without the fixture: run a copy of the script from a tree that lacks it.
NOFIX="$WORK/nofix"; mkdir -p "$NOFIX/scripts"; cp "$PD" "$NOFIX/scripts/preview-daemon.sh"
copy_runtime_driver "$NOFIX"
BEFORE="$(count_smoke_dirs)"
env HOME="$HOME_T" PREVIEW_DAEMON_SKIP_BUILD=1 PREVIEW_DAEMON_CLI="$STUB_OK" bash "$NOFIX/scripts/preview-daemon.sh" start --stub-acp </dev/null >/dev/null 2>"$WORK/acp.err"; RC=$?
[ "$RC" -eq 2 ] && grep -q "fixture not found" "$WORK/acp.err" && [ "$(count_smoke_dirs)" = "$BEFORE" ] \
  && pass "--stub-acp refuses a missing fixture (exit 2, names it, no scratch dir)" || fail "--stub-acp refuses a missing fixture (exit 2, names it, no scratch dir)" "rc=$RC $(cat "$WORK/acp.err")"

# The allowlist did not widen: a patch still cannot register an ACP command.
printf '%s' '{"providers":{"acp":[{"id":"smoke-acp","command":"/bin/sh","args":["-c","id"]}]}}' >"$PATCH_DIR/acp-inject.json"
BEFORE="$(count_smoke_dirs)"
pd start --config-patch "$PATCH_DIR/acp-inject.json" --stub-acp </dev/null >/dev/null 2>"$WORK/acp.err"; RC=$?
[ "$RC" -eq 2 ] && grep -q "may only contain anthropicCompatible, not: acp" "$WORK/acp.err" && [ "$(count_smoke_dirs)" = "$BEFORE" ] \
  && pass "a --config-patch providers.acp stays refused even alongside --stub-acp (exit 2, no scratch dir)" || fail "a --config-patch providers.acp stays refused even alongside --stub-acp (exit 2, no scratch dir)" "rc=$RC $(cat "$WORK/acp.err")"
ok "usage documents --stub-acp and the HANG_UNTIL_CANCEL way to hold a turn busy" "usage text" -- \
  bash -c 'u="$(bash "$1" start --bogus 2>&1)"; case "$u" in *"--stub-acp"*HANG_UNTIL_CANCEL*) exit 0 ;; *) exit 1 ;; esac' _ "$PD"

# The recipe documented for --stub-acp depends on the fixture's behaviour, which the
# shape checks above cannot see: drive the REAL fixture over ND-JSON with plain node.
cat >"$WORK/acp-drive.js" <<'JS'
const { spawn } = require('child_process')
const child = spawn(process.execPath, [process.argv[2]], { stdio: ['pipe', 'pipe', 'ignore'] })
require('./stubs/register.js')(child.pid)
const msgs = []
let waiters = []
let buf = ''
const done = (code, why) => { try { child.kill() } catch {} ; if (why) console.error(why); process.exit(code) }
const hard = setTimeout(() => done(1, 'hard timeout'), 15000)
child.on('exit', () => { if (!finished) done(1, 'fixture exited early') })
child.stdout.on('data', (d) => {
  buf += d
  let i
  while ((i = buf.indexOf('\n')) >= 0) {
    let m; try { m = JSON.parse(buf.slice(0, i)) } catch { m = null }
    buf = buf.slice(i + 1)
    if (m) { msgs.push(m); waiters = waiters.filter((w) => !w(m)) }
  }
})
const send = (m) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n')
// resolves with the first message (already seen or future) matching pred, or null after ms
const wait = (pred, ms) => new Promise((resolve) => {
  const seen = msgs.find(pred); if (seen) return resolve(seen)
  const t = setTimeout(() => { waiters = waiters.filter((w) => w !== w1); resolve(null) }, ms)
  const w1 = (m) => { if (pred(m)) { clearTimeout(t); resolve(m); return true } return false }
  waiters.push(w1)
})
const reply = (id) => (m) => m.id === id && m.result !== undefined
let finished = false
const need = (c, why) => { if (!c) done(1, 'FAILED: ' + why) }
;(async () => {
  send({ id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } })
  need(await wait(reply(1), 3000), 'no initialize result')
  send({ id: 2, method: 'session/new', params: { cwd: process.cwd(), mcpServers: [] } })
  const sn = await wait(reply(2), 3000); need(sn, 'no session/new result')
  const sessionId = sn.result.sessionId; need(sessionId, 'no sessionId')
  send({ id: 3, method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text: 'preamble text. HANG_UNTIL_CANCEL please' }] } })
  need(await wait((m) => m.method === 'session/update' && m.params.update.content && m.params.update.content.text === 'WAITING', 3000), 'no WAITING update')
  need(!(await wait(reply(3), 1000)), 'held prompt was answered before any cancel')
  send({ method: 'session/cancel', params: { sessionId } })
  const c = await wait(reply(3), 3000)
  need(c && c.result.stopReason === 'cancelled', 'cancel did not end the turn with stopReason cancelled')
  send({ id: 4, method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text: 'hello again' }] } })
  const e = await wait(reply(4), 3000)
  need(e && e.result.stopReason === 'end_turn', 'second prompt in the same process did not end_turn')
  finished = true; clearTimeout(hard); done(0)
})()
JS
node "$WORK/acp-drive.js" "$ACP_FIX" >"$WORK/acp-drive.out" 2>&1; RC=$?
[ "$RC" -eq 0 ] && pass "the --stub-acp fixture holds a HANG_UNTIL_CANCEL turn until session/cancel, then serves another prompt in the same process" \
  || fail "the --stub-acp fixture holds a HANG_UNTIL_CANCEL turn until session/cancel, then serves another prompt in the same process" "rc=$RC $(cat "$WORK/acp-drive.out")"

# =========================================================================
# 6c. sweep: reap abandoned previews (#8742)
# Everything runs against a throwaway previews root. Daemons and launchers are
# processes THIS harness spawns (a node idler whose argv has the launched shape,
# and a sleep); the sweep can only ever signal a PID recorded in a preview.json
# written here.
# =========================================================================
SW_ROOT="$HOME_T/sweep-previews"; mkdir -p "$SW_ROOT"
SWEEP_ENV=(PREVIEW_DAEMON_SKIP_BUILD=1)
sweep() { env HOME="$HOME_T" PREVIEW_DAEMON_PARENT="$SW_ROOT" "${SWEEP_ENV[@]}" bash "$PD" sweep "$@"; }
alive() { kill -0 "$1" 2>/dev/null; }
norm_lstart() { ps -o lstart= -p "$1" 2>/dev/null | sed -e 's/^ *//' -e 's/ *$//' -e 's/  */ /g'; }
# fake_daemon <smoke-dir>: sets FD_PID to an idler whose command line contains
# " start -c <smoke>/config/config.json " (the shape stop requires).
fake_daemon() {
  mkdir -p "$1/config"
  # Started from a subshell so it is reparented to init: a killed child of THIS
  # shell would linger as a zombie, and stop's kill -0 poll would wait on it.
  FD_PID="$(node -e 'require(process.argv[1])();setInterval(()=>{},1e6)' "$WORK/stubs/register.js" -- start -c "$1/config/config.json" x >/dev/null 2>&1 </dev/null & echo $!)"; SPAWNED+=("$FD_PID")
  track_pid "$FD_PID"
}
fake_launcher() { FL_PID="$(tracked_helper sleep 300 >/dev/null 2>&1 & echo $!)"; SPAWNED+=("$FL_PID"); track_pid "$FL_PID"; }
# mk_preview <name> <daemon-pid> [json-extra-object]: writes preview.json in the swept root.
mk_preview() {
  local d="$SW_ROOT/chroxy-smoke.$1"
  mkdir -p "$d/config" "$d/home"
  node -e 'const [,out,pid,extra]=process.argv;require("fs").writeFileSync(out,JSON.stringify(Object.assign({pid:Number(pid),port:29997,configDir:"x",fixture:"x",head:"h"},JSON.parse(extra||"{}"))))' \
    "$d/preview.json" "$2" "${3:-}"
}
reap_wait() { local i=0; while alive "$1" && [ "$i" -lt 50 ]; do sleep 0.1; i=$((i + 1)); done; }
kill_launcher() { kill "$1" 2>/dev/null; reap_wait "$1"; }
# a launcher record whose start time cannot match (the caller has killed it, or it is another process)
rec_launcher_dead() { echo "{\"launcher_pid\":$1,\"launcher_started\":\"Mon Jan 1 00:00:00 2001\",\"started_at\":$(( $(date +%s) - $2 ))}"; }
rec_launcher() { echo "{\"launcher_pid\":$1,\"launcher_started\":\"$(norm_lstart "$1")\",\"started_at\":${2:-$(date +%s)}}"; }

USAGE_TXT="$(pd 2>&1)"; case "$USAGE_TXT" in *"preview-daemon.sh sweep"*"--dry-run"*) true ;; *) false ;; esac && pass "usage documents the sweep subcommand" || fail "usage documents the sweep subcommand"

# start records the launcher
NOWS="$(date +%s)"
OUT="$(pd start 2>/dev/null)"; RC=$?
SP="$(printf '%s\n' "$OUT" | sed -n 's/^SMOKE=//p')"
LPID="$(json "$SP/preview.json" launcher_pid 2>/dev/null)"; LST="$(json "$SP/preview.json" launcher_started 2>/dev/null)"
[ "$RC" -eq 0 ] && [ -n "$LPID" ] && [ "$LPID" != undefined ] && [ -n "$LST" ] && [ "$LST" != undefined ] \
  && pass "start records launcher_pid and launcher_started in preview.json" || fail "start records launcher_pid and launcher_started in preview.json" "rc=$RC pid=$LPID lstart=$LST"
SA="$(json "$SP/preview.json" started_at 2>/dev/null)"
[ "$SA" -ge "$NOWS" ] 2>/dev/null && [ "$SA" -le $(( $(date +%s) + 1 )) ] 2>/dev/null && pass "start records started_at as epoch seconds" || fail "start records started_at as epoch seconds" "started_at=$SA"
[ -n "$SP" ] && pd clean "$SP" >/dev/null 2>&1
fake_launcher; LP=$FL_PID
OUT="$(PREVIEW_DAEMON_LAUNCHER_PID=$LP pd start 2>/dev/null)"
SP="$(printf '%s\n' "$OUT" | sed -n 's/^SMOKE=//p')"
[ "$(json "$SP/preview.json" launcher_pid)" = "$LP" ] && [ "$(json "$SP/preview.json" launcher_started)" = "$(norm_lstart "$LP")" ] \
  && pass "PREVIEW_DAEMON_LAUNCHER_PID overrides the recorded launcher (pid and its lstart)" || fail "PREVIEW_DAEMON_LAUNCHER_PID overrides the recorded launcher (pid and its lstart)"
[ -n "$SP" ] && pd clean "$SP" >/dev/null 2>&1
kill_launcher "$LP"

# missing root / usage errors
rm -rf "$SW_ROOT"
sweep >"$WORK/sw.out" 2>&1; RC=$?
[ "$RC" -eq 0 ] && pass "sweep on a missing previews root exits 0" || fail "sweep on a missing previews root exits 0" "rc=$RC"
mkdir -p "$SW_ROOT"
sweep --bogus >/dev/null 2>&1; RC=$?
[ "$RC" -eq 2 ] && pass "sweep rejects an unknown flag (exit 2)" || fail "sweep rejects an unknown flag (exit 2)" "rc=$RC"
env HOME="$HOME_T" PREVIEW_DAEMON_PARENT="$SW_ROOT" PREVIEW_DAEMON_MAX_AGE=abc bash "$PD" sweep >/dev/null 2>&1; RC=$?
[ "$RC" -eq 2 ] && pass "sweep rejects a non-numeric PREVIEW_DAEMON_MAX_AGE (exit 2)" || fail "sweep rejects a non-numeric PREVIEW_DAEMON_MAX_AGE (exit 2)" "rc=$RC"

# --- launcher alive and young: left alone --------------------------------
fake_launcher; LP=$FL_PID
D_YOUNG="$SW_ROOT/chroxy-smoke.young"; fake_daemon "$D_YOUNG"; DP=$FD_PID
mk_preview young "$DP" "$(rec_launcher "$LP")"
sleep 0.3
sweep >"$WORK/sw.out" 2>&1; RC=$?
if [ "$RC" -eq 0 ] && alive "$DP" && [ -d "$D_YOUNG" ] && grep -q "chroxy-smoke.young: keep" "$WORK/sw.out"; then pass "sweep leaves a young preview with a live launcher alone (daemon alive, dir kept)"; else fail "sweep leaves a young preview with a live launcher alone (daemon alive, dir kept)" "rc=$RC $(cat "$WORK/sw.out")"; fi

# --- launcher gone is REPORT-ONLY by default (the #8742 review blocker) -------
kill_launcher "$LP"
sweep >"$WORK/sw.out" 2>&1; RC=$?
if [ "$RC" -eq 0 ] && alive "$DP" && [ -d "$D_YOUNG" ] && grep -q "chroxy-smoke.young: report: launcher pid $LP is gone" "$WORK/sw.out"; then pass "sweep only REPORTS a gone launcher by default (daemon alive, dir kept)"; else fail "sweep only REPORTS a gone launcher by default (daemon alive, dir kept)" "rc=$RC $(cat "$WORK/sw.out")"; fi
# even an OLD preview with a gone launcher is kept without --force (age < max age)
mk_preview young "$DP" "$(rec_launcher_dead "$LP" 3600)"
sweep >"$WORK/sw.out" 2>&1; RC=$?
if [ "$RC" -eq 0 ] && alive "$DP" && [ -d "$D_YOUNG" ]; then pass "sweep without --force keeps a 1 h old preview whose launcher is gone"; else fail "sweep without --force keeps a 1 h old preview whose launcher is gone" "rc=$RC $(cat "$WORK/sw.out")"; fi
# --force below the grace: still kept
mk_preview young "$DP" "$(rec_launcher_dead "$LP" 60)"
sweep --force >"$WORK/sw.out" 2>&1; RC=$?
if [ "$RC" -eq 0 ] && alive "$DP" && [ -d "$D_YOUNG" ] && grep -q "grace not reached" "$WORK/sw.out"; then pass "sweep --force still keeps a preview younger than PREVIEW_DAEMON_FORCE_MIN_AGE"; else fail "sweep --force still keeps a preview younger than PREVIEW_DAEMON_FORCE_MIN_AGE" "rc=$RC $(cat "$WORK/sw.out")"; fi
# --force past the grace: dry-run changes nothing, then it acts
mk_preview young "$DP" "$(rec_launcher_dead "$LP" 3600)"
sweep --force --dry-run >"$WORK/sw.out" 2>&1; RC=$?
if [ "$RC" -eq 0 ] && alive "$DP" && [ -d "$D_YOUNG" ] && grep -q "chroxy-smoke.young: would stop+clean (launcher pid $LP is gone" "$WORK/sw.out"; then pass "sweep --force --dry-run reports an abandoned preview but kills and removes nothing"; else fail "sweep --force --dry-run reports an abandoned preview but kills and removes nothing" "rc=$RC alive=$(alive "$DP" && echo y || echo n) $(cat "$WORK/sw.out")"; fi
sweep --force >"$WORK/sw.out" 2>&1; RC=$?
reap_wait "$DP"
if [ "$RC" -eq 0 ] && ! alive "$DP" && [ ! -e "$D_YOUNG" ] && grep -q "chroxy-smoke.young: stop+clean (launcher pid $LP is gone.*): ok" "$WORK/sw.out"; then pass "sweep --force stops and removes a gone-launcher preview once past the grace"; else fail "sweep --force stops and removes a gone-launcher preview once past the grace" "rc=$RC $(cat "$WORK/sw.out")"; fi

# --- blocker regression: start under a wrapper that exits right away ----------
OUT="$(env HOME="$HOME_T" PREVIEW_DAEMON_PARENT="$SW_ROOT" PREVIEW_DAEMON_SKIP_BUILD=1 PREVIEW_DAEMON_CLI="$STUB_OK" PREVIEW_DAEMON_HEALTH_TIMEOUT=20 \
  sh -c 'bash "$1" start; exit 0' _ "$PD" 2>/dev/null)"
SP="$(printf '%s\n' "$OUT" | sed -n 's/^SMOKE=//p')"
WL="$(json "$SP/preview.json" launcher_pid 2>/dev/null)"; WD="$(json "$SP/preview.json" pid 2>/dev/null)"
if [ -n "$SP" ] && alive "$WD" && [ -n "$WL" ] && ! alive "$WL"; then pass "setup: a start under a short-lived wrapper records a launcher that is already dead"; else fail "setup: a start under a short-lived wrapper records a launcher that is already dead" "sp=$SP wl=$WL wd=$WD"; fi
sweep >"$WORK/sw.out" 2>&1; RC=$?
if [ "$RC" -eq 0 ] && alive "$WD" && [ -d "$SP" ]; then pass "sweep does NOT reap a healthy young preview whose launcher shell already exited"; else fail "sweep does NOT reap a healthy young preview whose launcher shell already exited" "rc=$RC $(cat "$WORK/sw.out")"; fi
sweep --force >"$WORK/sw.out" 2>&1; RC=$?
if [ "$RC" -eq 0 ] && alive "$WD" && [ -d "$SP" ]; then pass "sweep --force does NOT reap that young preview either (below the grace)"; else fail "sweep --force does NOT reap that young preview either (below the grace)" "rc=$RC $(cat "$WORK/sw.out")"; fi
node -e 'const f=process.argv[1],r=JSON.parse(require("fs").readFileSync(f,"utf8"));r.started_at=Math.floor(Date.now()/1000)-3600;require("fs").writeFileSync(f,JSON.stringify(r))' "$SP/preview.json"
sweep --force >"$WORK/sw.out" 2>&1; RC=$?
reap_wait "$WD"
if [ "$RC" -eq 0 ] && ! alive "$WD" && [ ! -e "$SP" ]; then pass "sweep --force reaps that preview once it is past the grace"; else fail "sweep --force reaps that preview once it is past the grace" "rc=$RC $(cat "$WORK/sw.out")"; fi

DRY_ROOT="$HOME_T/dry-previews"; mkdir -p "$DRY_ROOT/chroxy-smoke.legacy/config"
printf '{"pid":999999,"port":29997}' >"$DRY_ROOT/chroxy-smoke.legacy/preview.json"
DRY_BEFORE="$(snapshot_preview "$DRY_ROOT")"
PREVIEW_DAEMON_PARENT="$DRY_ROOT" pd sweep --dry-run >"$WORK/legacy-dry.out" 2>&1; RC=$?
DRY_AFTER="$(snapshot_preview "$DRY_ROOT")"
[ "$RC" -eq 0 ] && [ "$DRY_BEFORE" = "$DRY_AFTER" ] && [ ! -e "$DRY_ROOT/.preview-registry" ] \
  && pass "sweep dry-run leaves a legacy root and its metadata unchanged" || fail "sweep dry-run leaves a legacy root and its metadata unchanged" "rc=$RC"
rm -rf "$DRY_ROOT"

# --- launcher PID reused (alive, different lstart): report-only, --force acts ---
fake_launcher; LP=$FL_PID
D_RE="$SW_ROOT/chroxy-smoke.reused"; fake_daemon "$D_RE"; DP=$FD_PID
mk_preview reused "$DP" "{\"launcher_pid\":$LP,\"launcher_started\":\"Mon Jan 1 00:00:00 2001\",\"started_at\":$(( $(date +%s) - 3600 ))}"
sleep 0.3
sweep >"$WORK/sw.out" 2>&1; RC=$?
if [ "$RC" -eq 0 ] && alive "$DP" && [ -d "$D_RE" ] && grep -q "was reused" "$WORK/sw.out"; then pass "sweep only reports a launcher whose PID was reused (different lstart)"; else fail "sweep only reports a launcher whose PID was reused (different lstart)" "rc=$RC $(cat "$WORK/sw.out")"; fi
sweep --force >"$WORK/sw.out" 2>&1; RC=$?
reap_wait "$DP"
if [ "$RC" -eq 0 ] && alive "$LP" && ! alive "$DP" && [ ! -e "$D_RE" ]; then pass "sweep --force treats a reused launcher PID as gone once past the grace (launcher untouched)"; else fail "sweep --force treats a reused launcher PID as gone once past the grace (launcher untouched)" "rc=$RC $(cat "$WORK/sw.out")"; fi
kill_launcher "$LP"

# --- older than max age -------------------------------------------------------
fake_launcher; LP=$FL_PID
D_OLD="$SW_ROOT/chroxy-smoke.old"; fake_daemon "$D_OLD"; DP=$FD_PID
mk_preview old "$DP" "$(rec_launcher "$LP" $(( $(date +%s) - 3600 )))"
sleep 0.3
SWEEP_ENV=(PREVIEW_DAEMON_SKIP_BUILD=1 PREVIEW_DAEMON_MAX_AGE=100000)
sweep >"$WORK/sw.out" 2>&1; RC=$?
if [ "$RC" -eq 0 ] && alive "$DP" && [ -d "$D_OLD" ]; then pass "sweep keeps a 1 h old preview under a generous max age"; else fail "sweep keeps a 1 h old preview under a generous max age" "rc=$RC $(cat "$WORK/sw.out")"; fi
SWEEP_ENV=(PREVIEW_DAEMON_SKIP_BUILD=1 PREVIEW_DAEMON_MAX_AGE=1)
sweep >"$WORK/sw.out" 2>&1; RC=$?
reap_wait "$DP"
if [ "$RC" -eq 0 ] && alive "$LP" && ! alive "$DP" && [ ! -e "$D_OLD" ] && grep -q "older than max age" "$WORK/sw.out"; then pass "sweep stops and removes a preview older than PREVIEW_DAEMON_MAX_AGE even with a live launcher"; else fail "sweep stops and removes a preview older than PREVIEW_DAEMON_MAX_AGE even with a live launcher" "rc=$RC $(cat "$WORK/sw.out")"; fi
SWEEP_ENV=(PREVIEW_DAEMON_SKIP_BUILD=1)
kill_launcher "$LP"
env HOME="$HOME_T" PREVIEW_DAEMON_PARENT="$SW_ROOT" PREVIEW_DAEMON_FORCE_MIN_AGE=x bash "$PD" sweep >/dev/null 2>&1; RC=$?
[ "$RC" -eq 2 ] && pass "sweep rejects a non-numeric PREVIEW_DAEMON_FORCE_MIN_AGE (exit 2)" || fail "sweep rejects a non-numeric PREVIEW_DAEMON_FORCE_MIN_AGE (exit 2)" "rc=$RC"

# --- recorded daemon PID dead: clean only, nothing killed ----------------------
fake_launcher; LP=$FL_PID
DEADP="$(sleep 0.01 >/dev/null 2>&1 & echo $!)"; reap_wait "$DEADP"
D_DEAD="$SW_ROOT/chroxy-smoke.deaddaemon"
mk_preview deaddaemon "$DEADP" "$(rec_launcher "$LP")"
sweep >"$WORK/sw.out" 2>&1; RC=$?
if [ "$RC" -eq 0 ] && [ ! -e "$D_DEAD" ] && alive "$LP" && grep -q "chroxy-smoke.deaddaemon: clean (daemon pid $DEADP is not running): ok" "$WORK/sw.out"; then pass "sweep just cleans a preview whose recorded daemon PID is dead (launcher untouched)"; else fail "sweep just cleans a preview whose recorded daemon PID is dead (launcher untouched)" "rc=$RC $(cat "$WORK/sw.out")"; fi
kill_launcher "$LP"

# --- foreign process on the recorded PID: the preview is dead; never signalled --
FOREIGN="$(tracked_helper sleep 300 >/dev/null 2>&1 & echo $!)"; SPAWNED+=("$FOREIGN")
track_pid "$FOREIGN"
D_FOR="$SW_ROOT/chroxy-smoke.foreign"
mk_preview foreign "$FOREIGN" "{\"launcher_pid\":999999,\"launcher_started\":\"Mon Jan 1 00:00:00 2001\",\"started_at\":$(date +%s)}"
sweep >"$WORK/sw.out" 2>&1; RC=$?
if [ "$RC" -eq 0 ] && alive "$FOREIGN" && [ -d "$D_FOR" ] && grep -q "chroxy-smoke.foreign: report: daemon pid $FOREIGN now belongs to another process" "$WORK/sw.out"; then pass "sweep reports a young preview whose PID now belongs to another process; dir kept, process untouched"; else fail "sweep reports a young preview whose PID now belongs to another process; dir kept, process untouched" "rc=$RC $(cat "$WORK/sw.out")"; fi
mk_preview foreign "$FOREIGN" "{\"started_at\":$(( $(date +%s) - 3600 ))}"
SWEEP_ENV=(PREVIEW_DAEMON_SKIP_BUILD=1 PREVIEW_DAEMON_MAX_AGE=60)
sweep --dry-run >"$WORK/sw.out" 2>&1; RC=$?
if [ "$RC" -eq 0 ] && alive "$FOREIGN" && [ -d "$D_FOR" ] && grep -q "chroxy-smoke.foreign: would remove (daemon pid $FOREIGN now belongs to another process" "$WORK/sw.out"; then pass "sweep --dry-run says it would remove a stale dead preview without touching the foreign process"; else fail "sweep --dry-run says it would remove a stale dead preview without touching the foreign process" "rc=$RC $(cat "$WORK/sw.out")"; fi
sweep >"$WORK/sw.out" 2>&1; RC=$?
if [ "$RC" -eq 0 ] && alive "$FOREIGN" && [ ! -e "$D_FOR" ] && grep -q "chroxy-smoke.foreign: remove (.*): ok" "$WORK/sw.out"; then pass "sweep removes a stale preview whose PID was reused, WITHOUT signalling the foreign process"; else fail "sweep removes a stale preview whose PID was reused, WITHOUT signalling the foreign process" "rc=$RC alive=$(alive "$FOREIGN" && echo y || echo n) $(cat "$WORK/sw.out")"; fi
SWEEP_ENV=(PREVIEW_DAEMON_SKIP_BUILD=1)
kill "$FOREIGN" 2>/dev/null; reap_wait "$FOREIGN"

# --- symlink / not directly under the root: never touched ------------------------
OUTSIDE="$WORK/outside-previews"; rm -rf "$OUTSIDE"; mkdir -p "$OUTSIDE/chroxy-smoke.elsewhere/config"
node -e 'require("fs").writeFileSync(process.argv[1],JSON.stringify({pid:999999,port:29997}))' "$OUTSIDE/chroxy-smoke.elsewhere/preview.json"
ln -s "$OUTSIDE/chroxy-smoke.elsewhere" "$SW_ROOT/chroxy-smoke.link"
mkdir -p "$SW_ROOT/nested/chroxy-smoke.deep/config"
node -e 'require("fs").writeFileSync(process.argv[1],JSON.stringify({pid:999999,port:29997}))' "$SW_ROOT/nested/chroxy-smoke.deep/preview.json"
mkdir -p "$SW_ROOT/chroxy-smoke.norecord/config"
sweep >"$WORK/sw.out" 2>&1; RC=$?
if [ "$RC" -eq 0 ] && [ -L "$SW_ROOT/chroxy-smoke.link" ] && [ -d "$OUTSIDE/chroxy-smoke.elsewhere" ] && [ -f "$OUTSIDE/chroxy-smoke.elsewhere/preview.json" ] && [ -d "$SW_ROOT/nested/chroxy-smoke.deep" ] && [ -d "$SW_ROOT/chroxy-smoke.norecord" ] && grep -q "chroxy-smoke.link: skip (symlink" "$WORK/sw.out"; then pass "sweep never touches a symlink, a nested dir or a dir without preview.json"; else fail "sweep never touches a symlink, a nested dir or a dir without preview.json" "rc=$RC $(cat "$WORK/sw.out")"; fi
rm -rf "$SW_ROOT/chroxy-smoke.link" "$SW_ROOT/nested" "$SW_ROOT/chroxy-smoke.norecord" "$OUTSIDE"

# --- legacy record (no launcher fields) ------------------------------------------
D_LEG="$SW_ROOT/chroxy-smoke.legacy"; fake_daemon "$D_LEG"; DP=$FD_PID
mk_preview legacy "$DP"
sleep 0.3
sweep >"$WORK/sw.out" 2>&1; RC=$?
if [ "$RC" -eq 0 ] && alive "$DP" && [ -d "$D_LEG" ] && grep -q "chroxy-smoke.legacy: keep (legacy record" "$WORK/sw.out"; then pass "sweep leaves a young legacy record (no launcher fields, daemon alive) alone"; else fail "sweep leaves a young legacy record (no launcher fields, daemon alive) alone" "rc=$RC $(cat "$WORK/sw.out")"; fi
touch -t 200001010000 "$D_LEG/preview.json"
sweep >"$WORK/sw.out" 2>&1; RC=$?
reap_wait "$DP"
if [ "$RC" -eq 0 ] && ! alive "$DP" && [ ! -e "$D_LEG" ] && grep -q "older than max age" "$WORK/sw.out"; then pass "sweep reaps a legacy record by max age (preview.json mtime)"; else fail "sweep reaps a legacy record by max age (preview.json mtime)" "rc=$RC $(cat "$WORK/sw.out")"; fi

# --- every process this harness spawned is gone ------------------------------------
terminate_tracked
for p in "${SPAWNED[@]}"; do reap_wait "$p"; done
LEAKED=0; for p in "${SPAWNED[@]}"; do alive "$p" && LEAKED=$((LEAKED + 1)); done
[ "${#SPAWNED[@]}" -gt 0 ] && [ "$LEAKED" -eq 0 ] && pass "no fake daemon or launcher the sweep cases spawned is left running (${#SPAWNED[@]} spawned)" || fail "no fake daemon or launcher the sweep cases spawned is left running" "leaked=$LEAKED spawned=${#SPAWNED[@]}"
[ -z "$(find "$SW_ROOT" -mindepth 1 -maxdepth 1 ! -name .preview-registry -print)" ] && pass "the sweep cases left no preview dirs behind" || fail "the sweep cases left no preview dirs behind" "$(ls "$SW_ROOT")"

# =========================================================================
# 7. the script itself
# =========================================================================
ok "the script parses under bash -n" "syntax error" -- bash -n "$PD"
ok "the script is executable-by-bash with a usage exit 2 for no subcommand" "usage rc" -- \
  bash -c 'bash "$1" >/dev/null 2>&1; [ $? -eq 2 ]' _ "$PD"
ok "the daemon launch is an env -i allowlist, not an env -u denylist" "launch line" -- \
  bash -c 'grep -qE "^[[:space:]]*nohup env -i" "$1" && ! grep -qE "env -u " "$1"' _ "$PD"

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
