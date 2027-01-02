#!/usr/bin/env bash
#
# preview-daemon.sh — one tested recipe to set up, launch and tear down an
# isolated chroxy preview daemon for agent smoke runs (#8305).
#
# Every smoke run used to re-derive this by hand, and each copy missed
# something: a prose recipe once used an `env -u` DENYLIST and left the
# keychain on, which would let the preview daemon resolve the production API
# token, identity key and Discord webhook (environment beats config.json in
# mergeConfig; the OS keychain is machine-global, not scoped by
# CHROXY_CONFIG_DIR). This script is the single implementation.
#
# Usage:
#   scripts/preview-daemon.sh start [--expect-head <sha>] [--config-patch <file.json>]
#                                   [--stub-provider <port>] [--stub-acp]
#       Prints SMOKE=<dir>, URL=<origin> and HEAD=<sha>. Pass the SMOKE dir to
#       the other subcommands (or export PREVIEW_DAEMON_DIR).
#       --config-patch  deep-merges a JSON object into the scratch config.json
#                       before launch (objects merge, arrays and scalars replace).
#                       ALLOWLIST, fail closed: only these TOP-LEVEL keys may be
#                       set; any other key (apiToken, port, host, tunnel, noAuth,
#                       dangerouslySkipPermissions, externalUrl, mcpServers,
#                       codexBinary, notifications, ...) is refused with exit 2
#                       before anything is created. Only top-level keys and the
#                       providers rules are inspected.
#                         providers  register stub/proxy endpoints (object form; only
#                                    providers.anthropicCompatible, an array of HTTP
#                                    endpoint entries; entry fields limited to id label
#                                    baseUrl defaultModel models pricing contextWindow.
#                                    apiKeyEnv/credentialsKey (credentials) and
#                                    modelDiscovery are refused: a keyless stub needs none)
#                         provider   which registered provider new sessions default to
#                         model      the default model name
#                       A baseUrl to a real API is an explicit opt-in: it only
#                       egresses; no key reaches the daemon (env -i), so keyless.
#       --stub-provider registers a keyless providers.anthropicCompatible entry
#                       named smoke-stub at http://127.0.0.1:<port> (appended after
#                       any --config-patch entries). The stub server is yours to run.
#       --stub-acp      registers a keyless providers.acp entry, id smoke-acp, that
#                       spawns this checkout's scripted ACP agent
#                       (packages/server/tests/fixtures/fake-acp-agent.js) with the
#                       resolved Node binary, both as absolute paths. No network, no
#                       credentials. Unlike smoke-stub (a BYOK session, which refuses
#                       mid-turn input) an ACP session QUEUES input sent while a turn
#                       runs, so queued badges, the auto-flush and Stop discarding
#                       queued follow-ups (message_dequeued reason interrupted) can
#                       be smoked. It is registered, not selected: pass
#                       --config-patch with {"provider":"smoke-acp"} (or create the
#                       session with provider smoke-acp). To hold a turn busy, send a
#                       prompt containing HANG_UNTIL_CANCEL; the agent then waits
#                       until session/cancel (Stop). Queue follow-ups, then press
#                       Stop only once the held turn shows as busy: the agent arms
#                       its cancel wait when it receives the prompt, and a cancel
#                       that arrives earlier is ignored (the turn then hangs). Any other prompt streams a short reply and ends. A
#                       --config-patch still cannot set providers.acp; only this
#                       flag registers it, and only this fixture. Refused (exit 2,
#                       nothing created) if the fixture file is missing.
#   scripts/preview-daemon.sh restart <smoke-dir> [--expect-head <sha>]
#       Revalidate, PID-guarded stop if running, then launch on the SAME isolated
#       home, retaining state and token. Only script-created dirs with an origin
#       marker AND an out-of-tree creation record are restartable (recreate older previews).
#       Stopped-tree files are untrusted: agents, tools or edits can change them;
#       every restart revalidates them. Used trees with symlinks/sockets/hard links
#       are refused by design: recreate with start. Files read from home/ are
#       permission-checked, not content-checked, beyond config and session state.
#       Locks exclude concurrent script operations;
#       validated config is atomically published and directory identity rechecked.
#       An active same-uid racer is outside the absolute guarantee (it could also
#       edit this script/user config); these checks narrow, not eliminate, that race.
#       Predictable input refusals exit 2 before stopping or changing the preview.
#       A replacement detected during stop/launch preparation also aborts. A fresh free
#       port is selected; read URL=/preview.json again after restart.
#   scripts/preview-daemon.sh url    <smoke-dir>   print the daemon origin
#   scripts/preview-daemon.sh status <smoke-dir>   exit 0 only if it is up and healthy
#   scripts/preview-daemon.sh stop   <smoke-dir>   SIGTERM the recorded PID, PID-guarded
#   scripts/preview-daemon.sh clean  <smoke-dir>   stop, then remove the dir (it holds the token)
#   scripts/preview-daemon.sh sweep  [--dry-run] [--force]   reap ABANDONED previews (#8742)
#       Looks at every preview dir directly under the previews root. AGE is what
#       reaps automatically: a preview older than PREVIEW_DAEMON_MAX_AGE seconds
#       (default 21600, 6 h) is stopped (PID-guarded) and removed. A preview whose
#       recorded daemon PID is not running is just removed (nothing is signalled).
#       The recorded LAUNCHER (launcher_pid + launcher_started in preview.json) is
#       ADVISORY only: it is the immediate parent of `start`, which is often a
#       short-lived shell (every agent tool call is its own shell; `$(...)` and
#       pipes fork a subshell that exits when start returns), so a gone launcher
#       does not prove the run is over. By default a gone or PID-reused launcher is
#       only REPORTED. --force additionally stops+removes such a preview, but only
#       once it is at least PREVIEW_DAEMON_FORCE_MIN_AGE seconds old (default 1800,
#       30 min), so even a forced sweep cannot reap a smoke that just started.
#       Records without launcher fields are only ever reaped by age or a dead
#       daemon (their age is the preview.json mtime). If the recorded PID now
#       belongs to ANOTHER process the preview is dead: it is reported, and once
#       stale (older than max age, or --force past the grace with a gone launcher)
#       its dir is removed WITHOUT signalling anything. Stops only go through the
#       PID-guarded stop. One line per preview; exit 0 if all were handled, 4 if a
#       stop was refused, 1 on any other failure. --dry-run changes nothing.
#       `start` does NOT sweep on its own.
#
# Then:  node packages/server/tests/smoke-test.mjs --preview <smoke-dir>/preview.json
#
# Smoke recipe with a keyless stub provider (no credentials, no CLI wrapper):
#   node my-stub.mjs 18470 &                       # any Anthropic /v1/messages SSE stub
#   scripts/preview-daemon.sh start --stub-provider 18470   # -> SMOKE=<dir>
#   # create a session with provider "smoke-stub" over WS or the dashboard, send a turn
#   scripts/preview-daemon.sh stop <dir>           # save/restore smoke step
#   scripts/preview-daemon.sh restart <dir>        # same home; reconnect to new URL=
#   scripts/preview-daemon.sh clean <dir>; kill %1
# Or hand-roll the overlay:  --config-patch patch.json  where patch.json is
#   {"providers":{"anthropicCompatible":[{"id":"smoke-stub","label":"smoke-stub",
#     "baseUrl":"http://127.0.0.1:18470","defaultModel":"stub","models":["stub"]}]}}
#
# Exit codes: 0 ok, 1 failure, 2 usage / refused configuration,
#             3 --expect-head mismatch, 4 stop/clean refused (PID is not ours;
#             for sweep: any preview's stop was refused).
#
# Safety properties (each is proven by scripts/__tests__/preview-daemon.test.sh):
#   - The daemon starts under `env -i` with an ALLOWLIST (HOME USER TERM LANG
#     TMPDIR PATH CHROXY_CONFIG_DIR CHROXY_DISABLE_KEYCHAIN
#     CHROXY_CRED_DISABLE_KEYCHAIN). Nothing the caller exported reaches it.
#   - Keychain access is off in both layers; HOME is a fixture dir under the
#     scratch dir, so nothing reads the real ~/.claude or ~/.chroxy.
#   - The daemon's PATH is a node-only symlink dir under $SMOKE plus
#     /usr/bin:/bin:/usr/sbin:/sbin, so gh/claude/codex (which keep their own
#     login-keychain items that CHROXY_*_DISABLE_KEYCHAIN does not cover) are not
#     reachable. RESIDUAL: a CLI installed under /usr/bin or /bin is still on
#     PATH, and a smoke that genuinely needs a provider CLI must get an explicit
#     opt-in flag, never the default.
#   - It never uses port 8765, 3131, 8080 or 3000. The port is picked just before
#     launch, from 20000-31999 (below the Linux 32768+ and macOS 49152+ ephemeral
#     ranges), and must be free.
#   - An interrupted or failed `start` kills the daemon it launched and removes
#     the scratch dir (it holds the token) via an EXIT/INT/TERM trap.
#   - stop only signals the recorded PID after `ps` shows the exact launched
#     command shape (`start -c $SMOKE/config/config.json`) for that process. Never a pattern kill, never SIGKILL.
#   - clean refuses to remove anything that is not a dir this script created,
#     directly under the previews root ($PREVIEW_DAEMON_PARENT or
#     $HOME/chroxy-previews; pass the same env as at start).
#   - --expect-head also refuses a tree with tracked modifications: the preview
#     serves the working tree, so a dirty tree would make the head label a lie.
#
#   - A --config-patch can never weaken the isolation: the guarded keys above are
#     refused up front (top-level key presence, however nested the value), and
#     the patched config is rewritten mode 0600. When unsure a key is guarded.
#
# Test hooks (not for normal use): PREVIEW_DAEMON_CLI (daemon entry point),
# PREVIEW_DAEMON_PORT (fixed port), PREVIEW_DAEMON_SKIP_BUILD=1,
# PREVIEW_DAEMON_HEALTH_TIMEOUT (seconds), PREVIEW_DAEMON_PARENT,
# PREVIEW_DAEMON_NODE_DIR, PREVIEW_DAEMON_LAUNCHER_PID (record this PID as the
# launcher instead of the script's parent; use when `start` runs under a
# short-lived wrapper), PREVIEW_DAEMON_MAX_AGE (sweep max age, seconds),
# PREVIEW_DAEMON_FORCE_MIN_AGE (sweep --force grace, seconds).

set -uo pipefail

CDPATH=''
ROOT="$(cd "$(dirname "$0")/.." && pwd -P)" || { echo "preview-daemon: cannot resolve repo root" >&2; exit 1; }

BANNED_PORTS="8765 3131 8080 3000"
MARKER='chroxy-smoke.'

die() { echo "preview-daemon: $*" >&2; exit "${2:-1}"; }

usage() {
  sed -n '2,/^$/p' "$0" | sed -n '/^# Usage:/,/^# Then:/p' | sed 's/^# \{0,1\}//' >&2
  exit 2
}

# --- Node runtime ---------------------------------------------------------
resolve_node_dir() {
  local cand version major minor
  if [ -n "${PREVIEW_DAEMON_NODE_DIR:-}" ]; then
    [ -x "$PREVIEW_DAEMON_NODE_DIR/node" ] || { echo "preview-daemon: no executable node at $PREVIEW_DAEMON_NODE_DIR/node" >&2; return 1; }
    ( cd "$PREVIEW_DAEMON_NODE_DIR" && pwd -P ); return $?
  fi
  for cand in "$(dirname "$(command -v node 2>/dev/null || echo /nonexistent/node)")" \
              /opt/homebrew/opt/node@22/bin; do
    [ -x "$cand/node" ] || continue
    version="$(NODE_OPTIONS='' "$cand/node" --version 2>/dev/null)" || continue
    [[ "$version" =~ ^v([0-9]+)\.([0-9]+)\.[0-9]+$ ]] || continue
    major="${BASH_REMATCH[1]}"; minor="${BASH_REMATCH[2]}"
    (( (major == 22 && minor >= 13) || (major == 23 && minor >= 4) || major > 23 )) || continue
    ( cd "$cand" && pwd -P ); return $?
  done
  return 1
}

# Bound the driver too: a broken interpreter may never start the JS guard.
check_runtime() {
  local output child deadline rc
  output="$(mktemp "${TMPDIR:-/tmp}/chroxy-runtime.XXXXXX")" || return 1
  ( ulimit -f 64; exec env -i "$NODE_BIN/node" "$ROOT/packages/server/src/runtime-preflight.js" \
      --exe "$NODE_BIN/node" --cli "$1" --site preview ) >"$output" 2>&1 &
  child=$!
  deadline=$((SECONDS + 22))
  while kill -0 "$child" 2>/dev/null; do
    if [ "$SECONDS" -ge "$deadline" ]; then
      kill -KILL "$child" 2>/dev/null || true
      wait "$child" 2>/dev/null || true
      rm -f "$output"
      echo 'preview-daemon: runtime check did not finish within 22 seconds' >&2
      return 1
    fi
    sleep 0.1
  done
  wait "$child"; rc=$?
  cat "$output" >&2
  rm -f "$output"
  if [ "$rc" -ne 0 ]; then
    echo 'preview-daemon: replacement runtime check failed; see the reason above' >&2
    return 1
  fi
}

# A missing lsof must never read as "port free": refuse up front.
preflight() {
  local t missing=''
  for t in lsof curl git ps; do
    command -v "$t" >/dev/null 2>&1 || missing="$missing $t"
  done
  [ -z "$missing" ] || die "required tool(s) not on PATH:$missing" 1
}

port_listener_pids() { lsof -nP -iTCP:"$1" -sTCP:LISTEN -t 2>/dev/null || true; }

is_banned_port() {
  local p
  for p in $BANNED_PORTS; do [ "$1" = "$p" ] && return 0; done
  return 1
}

# Validate the test-hook override early (before anything is created).
validate_port_override() {
  [ -n "${PREVIEW_DAEMON_PORT:-}" ] || return 0
  case "$PREVIEW_DAEMON_PORT" in ''|*[!0-9]*) die "PREVIEW_DAEMON_PORT is not a number: $PREVIEW_DAEMON_PORT" 2 ;; esac
  case "$PREVIEW_DAEMON_PORT" in 0*) die "PREVIEW_DAEMON_PORT must use canonical decimal notation" 2 ;; esac
  [ "$PREVIEW_DAEMON_PORT" -ge 1 ] && [ "$PREVIEW_DAEMON_PORT" -le 65535 ] || die "PREVIEW_DAEMON_PORT out of range" 2
  is_banned_port "$PREVIEW_DAEMON_PORT" && die "port $PREVIEW_DAEMON_PORT is reserved (production/common dev port); refusing" 2
  return 0
}

# Called immediately before launch, so the window between "free" and "bound" is
# as small as it can be. Range 20000-31999 avoids both ephemeral ranges.
pick_port() {
  local p tries=0
  if [ -n "${PREVIEW_DAEMON_PORT:-}" ]; then
    p="$PREVIEW_DAEMON_PORT"
    [ -z "$(port_listener_pids "$p")" ] || die "port $p already has a listener; refusing" 2
    echo "$p"; return 0
  fi
  while [ "$tries" -lt 50 ]; do
    p=$((20000 + RANDOM % 12000))
    tries=$((tries + 1))
    is_banned_port "$p" && continue
    [ -z "$(port_listener_pids "$p")" ] || continue
    echo "$p"; return 0
  done
  return 1
}

# --- preview.json access --------------------------------------------------
# Field reader. Uses the resolved node; the record is JSON this script wrote.
rec() { "$NODE_BIN/node" -e '
  const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))
  const v = r[process.argv[2]]
  if (v === undefined || v === null) process.exit(3)
  process.stdout.write(String(v))' "$1/preview.json" "$2"; }

# Reject spelling ambiguities BEFORE command substitution can strip newlines.
validate_path_spelling() {
  local input="$1"
  case "$input" in /*) ;; *) die "smoke path must be absolute" 2 ;; esac
  case "$input" in */|*//*|*/./*|*/../*|*/.|*/..) die "noncanonical smoke path" 2 ;; esac
  validate_path_controls "$input"
}

validate_path_controls() {
  case "$1" in *[[:cntrl:]]*) die "control characters in smoke path" 2 ;; esac
}

canonical_dir() {
  [ -n "${1:-}" ] || die "missing <smoke-dir> (or set PREVIEW_DAEMON_DIR)" 2
  validate_path_spelling "$1"
  local ancestor="$1"
  while [ "$ancestor" != / ]; do
    [ ! -L "$ancestor" ] || die "symlink in smoke path: $ancestor" 2
    ancestor="${ancestor%/*}"; [ -n "$ancestor" ] || ancestor=/
  done
  [ -d "$1" ] || die "not a directory: $1" 2
  ( cd "$1" && pwd -P )
}

# Is the recorded pid ours? 0 = ours, 1 = no such process, 4 = alive but NOT ours.
# Ours means the exact launched shape, not merely a command line mentioning the dir.
pid_ownership() {
  local pid="$1" smoke="$2" cmd
  cmd="$(ps -o command= -p "$pid" 2>/dev/null || true)"
  [ -n "$cmd" ] || return 1
  case "$cmd" in
    *" start -c $smoke/config/config.json "*) return 0 ;;
    *) return 4 ;;
  esac
}

# Start time of a process as ps prints it (1 s resolution), whitespace-normalised;
# empty when the process does not exist. Used to tell a launcher from a later
# process that reused its PID.
proc_lstart() {
  ps -o lstart= -p "$1" 2>/dev/null | sed -e 's/^ *//' -e 's/ *$//' -e 's/  */ /g'
}

# Out-of-tree authority and per-preview mkdir lock. Never store a token here.
REGISTRY_DIR=''
LOCK_DIR=''
LOCK_STARTED=''
LOCK_OWNER_DIR=''
registry_init() {
  local parent="$1"
  REGISTRY_DIR="$parent/.preview-registry"
  ( umask 077; mkdir -m 700 "$REGISTRY_DIR" ) 2>/dev/null || [ -d "$REGISTRY_DIR" ] || die "cannot create preview registry" 2
  "$NODE_BIN/node" -e '
    const fs=require("fs")
    for (const [p, mode] of [[process.argv[1], null], [process.argv[2], 0o700]]) {
      const s=fs.lstatSync(p)
      if (!s.isDirectory() || s.uid!==process.getuid() || (s.mode & 0o022) ||
          (mode!==null && (s.mode & 0o777)!==mode)) process.exit(2)
    }' "$parent" "$REGISTRY_DIR" || die "unsafe preview registry/parent" 2
}

release_lock() {
  [ -n "$LOCK_DIR" ] || return 0
  # The empty owner directory is an atomic claim: exactly one release/reclaimer
  # can remove it. No contender writes inside a live owners lock.
  if rmdir -- "$LOCK_OWNER_DIR" 2>/dev/null; then
    rmdir -- "$LOCK_DIR" 2>/dev/null || true
  fi
  LOCK_DIR=''
  LOCK_OWNER_DIR=''
}

acquire_lock() {
  local smoke="$1" lock owner started current identity claim pending busy_code="${2:-2}"
  local claims=()
  [ "$LOCK_DIR" != "$REGISTRY_DIR/$(basename "$smoke").lock" ] || return 0
  registry_init "$(dirname "$smoke")"
  lock="$REGISTRY_DIR/$(basename "$smoke").lock"
  if [ -e "$lock" ] || [ -L "$lock" ]; then
    [ -d "$lock" ] && [ ! -L "$lock" ] || die "unsafe preview lock" 2
    claims=("$lock"/owner.*)
    if [ "${#claims[@]}" -eq 1 ] && [ -d "${claims[0]}" ] && [ ! -L "${claims[0]}" ]; then
      claim="${claims[0]}"
      identity="${claim##*/}"; identity="${identity#owner.}"
      owner="${identity%%.*}"; started="${identity#*.}"
      case "$owner" in ''|*[!0-9]*) die "invalid lock owner" 2 ;; esac
      current="$(proc_lstart "$owner")"
      if [ -z "$started" ] || { [ -n "$current" ] && [ "$current" = "$started" ]; }; then
        die "preview is locked by pid $owner" "$busy_code"
      fi
      # Only the winner of this exact old claim may remove the enclosing lock.
      rmdir -- "$claim" 2>/dev/null || die "stale preview lock changed during reclamation" "$busy_code"
    else
      # Recover legacy acquisitions interrupted before their owner claim. New
      # acquisitions publish a nonempty directory atomically, including after
      # reclamation. rmdir below can never remove a published replacement.
      "$NODE_BIN/node" -e '
        const s=require("fs").lstatSync(process.argv[1])
        process.exit(Date.now()-s.mtimeMs >= 10000 ? 0 : 1)' "$lock" \
        || die "preview is locked (owner not yet recorded)" "$busy_code"
    fi
    rmdir -- "$lock" 2>/dev/null || die "preview lock changed during reclamation" "$busy_code"
  fi
  LOCK_STARTED="$(proc_lstart "$$")"
  [ -n "$LOCK_STARTED" ] || die "cannot determine lock owner start time" 1
  pending="$( ( umask 077; mktemp -d "$REGISTRY_DIR/.lock.XXXXXX" ) )" || die "cannot prepare preview lock" 1
  claim="owner.$$.$LOCK_STARTED"
  if ! mkdir -m 700 "$pending/$claim"; then
    rmdir -- "$pending"; die "cannot record lock owner" 1
  fi
  # Use rename(2), not mv (which nests the source under an existing target).
  # A published lock is nonempty, so rename cannot replace another owner.
  if ! "$NODE_BIN/node" -e 'require("fs").renameSync(process.argv[1],process.argv[2])' "$pending" "$lock" 2>/dev/null; then
    rmdir -- "$pending/$claim" "$pending"
    die "preview lock acquired by another operation" "$busy_code"
  fi
  LOCK_DIR="$lock"
  LOCK_OWNER_DIR="$lock/$claim"
}

# Check the original object, not just a name that could have been replaced while
# stopped. Run again after writes, immediately before opening the launch log.
verify_creation() {
  "$NODE_BIN/node" -e '
    const fs=require("fs"), path=require("path"), [,smoke,registry]=process.argv
    try {
      let p="/"
      for (const part of smoke.split("/").filter(Boolean)) {
        p=path.join(p,part)
        if(fs.lstatSync(p).isSymbolicLink()) throw Error("symlink in path")
      }
      const f=registry+"/"+path.basename(smoke)+".json", rs=fs.lstatSync(f)
      if(!rs.isFile() || rs.uid!==process.getuid() || (rs.mode&0o777)!==0o600 || rs.nlink!==1)
        throw Error("unsafe creation record")
      const r=JSON.parse(fs.readFileSync(f,"utf8")), s=fs.lstatSync(smoke)
      if(r.smoke!==smoke || r.name!==path.basename(smoke) || !s.isDirectory() ||
          r.dev!==s.dev || r.ino!==s.ino || r.uid!==s.uid || s.uid!==process.getuid() ||
          (s.mode&0o777)!==0o700 || !Number.isSafeInteger(r.createdAt) ||
          !/^[0-9a-f]{64}$/.test(r.tokenHash)) throw Error("preview identity changed")
    } catch(e) { console.error("preview-daemon: REFUSING creation identity: "+e.message); process.exit(2) }
  ' "$1" "$REGISTRY_DIR" || exit 2
}

remove_registry_entry() { rm -f -- "$REGISTRY_DIR/$(basename "$1").json"; }

# --- subcommands ----------------------------------------------------------
cmd_stop() {
  local smoke pid port rc i
  smoke="$(canonical_dir "${1:-${PREVIEW_DAEMON_DIR:-}}")" || exit $?
  NODE_BIN="$(resolve_node_dir)" || die "no Node.js found (set PREVIEW_DAEMON_NODE_DIR)" 1
  acquire_lock "$smoke"
  [ -f "$smoke/preview.json" ] || die "no preview.json in $smoke; nothing to stop" 1
  pid="$(rec "$smoke" pid)" || die "preview.json has no pid" 1
  port="$(rec "$smoke" port)" || die "preview.json has no port" 1
  case "$pid" in ''|*[!0-9]*) die "recorded pid is not a number: $pid" 1 ;; esac

  pid_ownership "$pid" "$smoke"; rc=$?
  if [ "$rc" -eq 4 ]; then
    die "REFUSING to stop pid $pid: its command line is not \"start -c $smoke/config/config.json\" (stale pid reused by another process?). Nothing was killed." 4
  fi
  if [ "$rc" -eq 0 ]; then
    kill -TERM "$pid" 2>/dev/null || true
    i=0
    while [ "$i" -lt 75 ]; do
      kill -0 "$pid" 2>/dev/null || break
      sleep 0.2; i=$((i + 1))
    done
    if kill -0 "$pid" 2>/dev/null; then
      die "pid $pid did not exit within 15s of SIGTERM; not escalating to SIGKILL" 1
    fi
    echo "stopped pid $pid"
  else
    echo "pid $pid is not running"
  fi
  # Restart has confirmed the recorded daemon is gone and will use a new port.
  [ "${2:-}" != restart ] || return 0
  if [ -n "$(port_listener_pids "$port")" ]; then
    die "port $port still has a listener after stop" 1
  fi
  echo "port $port is free"
}

# Refuse (exit 4) unless $1 (a canonical path) is a dir this script created,
# directly under the previews root. Restart uses the same guard with exit 2 and
# additional filesystem checks after canonical_dir rejects links/ambiguous spelling.
guard_removable() {
  local smoke="$1" base refuse_code="${2:-4}"
  base="$(basename "$smoke")"
  case "$base" in "$MARKER"*) ;; *) die "REFUSING $smoke: not a $MARKER* dir" "$refuse_code" ;; esac
  [ -f "$smoke/preview.json" ] && [ -d "$smoke/config" ] \
    || die "REFUSING $smoke: no preview.json/config (not created by this script)" "$refuse_code"
  local want_parent; want_parent="$(cd "${PREVIEW_DAEMON_PARENT:-${HOME:-/nonexistent}/chroxy-previews}" 2>/dev/null && pwd -P)" \
    || die "REFUSING $smoke: the previews root does not exist" "$refuse_code"
  [ "$(dirname "$smoke")" = "$want_parent" ] \
    || die "REFUSING $smoke: not directly under the previews root $want_parent" "$refuse_code"
  if [ "$refuse_code" -eq 2 ]; then
    verify_creation "$smoke"
    "$NODE_BIN/node" -e '
      const fs = require("fs"), path = require("path")
      const [, input, nodeDir] = process.argv
      const refuse = m => { console.error("preview-daemon: REFUSING restart: " + m); process.exit(2) }
      try {
        // Recheck the single canonical spelling, including all ancestors.
        let p = path.isAbsolute(input) ? path.parse(input).root : process.cwd()
        for (const part of input.split(path.sep).filter(Boolean)) {
          p = path.join(p, part)
          if (fs.lstatSync(p).isSymbolicLink()) refuse("symlink in path: " + p)
        }
        const smoke = fs.realpathSync(input)
        const walk = p => {
          const s = fs.lstatSync(p)
          // Only the exact node/npm/npx links start made are permitted. Nothing
          // else in the tree may redirect a read, write or executable lookup.
          if (s.isSymbolicLink() && path.dirname(p) === smoke + "/bin" &&
              ["node", "npm", "npx"].includes(path.basename(p)) &&
              fs.readlinkSync(p) === nodeDir + "/" + path.basename(p) && s.uid === process.getuid()) return
          if (s.isSymbolicLink() || (!s.isDirectory() && !s.isFile())) refuse("not a regular file/directory: " + p)
          if (s.uid !== process.getuid() || (s.mode & 0o022)) refuse("unsafe owner/mode: " + p)
          if (s.isDirectory() && (s.mode & 0o777) !== 0o700) refuse("directory must be 0700: " + p)
          if (s.isFile() && (p === smoke + "/.preview-origin.json" ||
              p.startsWith(smoke + "/config/") || p.startsWith(smoke + "/home/")) &&
              (s.mode & 0o777) !== 0o600) refuse("token-bearing file must be 0600: " + p)
          if (s.isFile() && s.nlink !== 1) refuse("hard-linked file: " + p)
          if (path.dirname(p) === smoke + "/bin") refuse("unexpected PATH entry: " + p)
          if (s.isDirectory()) for (const n of fs.readdirSync(p)) walk(path.join(p, n))
        }
        walk(smoke)
        for (const n of ["preview.json", ".preview-origin.json", "config/config.json"])
          if (!fs.lstatSync(smoke + "/" + n).isFile()) refuse("missing regular " + n)
        for (const n of ["config", "home", "tmp", "fixture", "bin"])
          if (!fs.lstatSync(smoke + "/" + n).isDirectory()) refuse("missing directory " + n)
        if (!fs.lstatSync(smoke + "/bin/node").isSymbolicLink()) refuse("missing node link")
      } catch (e) { refuse(e.message) }' "$1" "$NODE_BIN" || exit 2
  fi
}

cmd_clean() {
  local smoke
  smoke="$(canonical_dir "${1:-${PREVIEW_DAEMON_DIR:-}}")" || exit $?
  NODE_BIN="$(resolve_node_dir)" || die "no Node.js found" 1
  acquire_lock "$smoke"
  guard_removable "$smoke"
  cmd_stop "$smoke"   # exits non-zero (leaving $smoke) if the daemon cannot be stopped
  rm -rf -- "$smoke" || die "could not remove $smoke" 1
  remove_registry_entry "$smoke"
  echo "removed $smoke"
}

# Remove a preview dir whose daemon is already gone, signalling NOTHING (the
# recorded PID now belongs to another process). Same removal guards as clean.
cmd_remove_dead() {
  local smoke
  smoke="$(canonical_dir "${1:-}")" || exit $?
  NODE_BIN="$(resolve_node_dir)" || die "no Node.js found" 1
  acquire_lock "$smoke"
  guard_removable "$smoke"
  rm -rf -- "$smoke" || die "could not remove $smoke" 1
  remove_registry_entry "$smoke"
  echo "removed $smoke"
}

# Reap abandoned previews (#8742). Only ever acts on dirs directly under the
# previews root that carry a preview.json; stops only via cmd_stop's PID guard.
cmd_sweep() {
  local dry=0 force=0 minage parent d name pid lp ls_rec started now age maxage cur action reason rc out worst=0 n=0 dstate lgone stale forceable note
  while [ $# -gt 0 ]; do
    case "$1" in
      --dry-run) dry=1; shift ;;
      --force) force=1; shift ;;
      *) usage ;;
    esac
  done
  maxage="${PREVIEW_DAEMON_MAX_AGE:-21600}"
  case "$maxage" in ''|*[!0-9]*) die "PREVIEW_DAEMON_MAX_AGE is not a number: $maxage" 2 ;; esac
  [ "$maxage" -ge 1 ] || die "PREVIEW_DAEMON_MAX_AGE must be at least 1: $maxage" 2
  minage="${PREVIEW_DAEMON_FORCE_MIN_AGE:-1800}"
  case "$minage" in ''|*[!0-9]*) die "PREVIEW_DAEMON_FORCE_MIN_AGE is not a number: $minage" 2 ;; esac
  [ "$minage" -ge 1 ] || die "PREVIEW_DAEMON_FORCE_MIN_AGE must be at least 1: $minage" 2
  NODE_BIN="$(resolve_node_dir)" || die "no Node.js found (set PREVIEW_DAEMON_NODE_DIR)" 1
  parent="${PREVIEW_DAEMON_PARENT:-${HOME:-/nonexistent}/chroxy-previews}"
  if [ ! -d "$parent" ]; then echo "no previews root at $parent; nothing to sweep"; return 0; fi
  parent="$(cd "$parent" && pwd -P)" || die "cannot enter $parent" 1
  now="$(date +%s)"

  for d in "$parent/$MARKER"*; do
    [ -e "$d" ] || [ -L "$d" ] || continue
    name="$(basename "$d")"
    if [ -L "$d" ]; then echo "$name: skip (symlink; never touched)"; continue; fi
    [ -d "$d" ] || continue
    if [ ! -f "$d/preview.json" ]; then echo "$name: skip (no preview.json)"; continue; fi
    n=$((n + 1))
    (
      trap release_lock EXIT
      if [ "$dry" -eq 1 ]; then
        # Observation needs no lock mutation. A busy preview is reported without
        # reading its transient record; a legacy dry run creates no registry.
        if [ -d "$parent/.preview-registry/$name.lock" ]; then
          echo "$name: skip (locked)"; exit 0
        fi
      else
        acquire_lock "$d" 5
      fi
      pid="$(rec "$d" pid 2>/dev/null)"
      case "$pid" in ''|*[!0-9]*) echo "$name: FAILED (preview.json has no usable pid; not touching it)"; exit 1 ;; esac

      # Age: started_at (epoch s), else the record's mtime for legacy files.
      started="$(rec "$d" started_at 2>/dev/null)"
      case "$started" in ''|*[!0-9]*) started="$("$NODE_BIN/node" -e 'process.stdout.write(String(Math.floor(require("fs").statSync(process.argv[1]).mtimeMs/1000)))' "$d/preview.json" 2>/dev/null)" ;; esac
      case "$started" in ''|*[!0-9]*) started="$now" ;; esac
      age=$((now - started))

      pid_ownership "$pid" "$d"; dstate=$?
      action=''; reason=''; lgone=''
      lp="$(rec "$d" launcher_pid 2>/dev/null)"; ls_rec="$(rec "$d" launcher_started 2>/dev/null)"
      case "$lp" in ''|*[!0-9]*) lp='' ;; esac
      # The launcher is ADVISORY (the immediate parent of start, often a short-lived
      # shell): a gone one is reported, never grounds for a signal by itself.
      if [ -n "$lp" ] && [ -n "$ls_rec" ]; then
        cur="$(proc_lstart "$lp")"
        if [ -z "$cur" ]; then lgone="launcher pid $lp is gone"
        elif [ "$cur" != "$ls_rec" ]; then lgone="launcher pid $lp was reused (started \"$cur\", recorded \"$ls_rec\")"
        fi
      fi
      stale=0; [ "$age" -gt "$maxage" ] && stale=1
      forceable=0; [ "$force" -eq 1 ] && [ -n "$lgone" ] && [ "$age" -ge "$minage" ] && forceable=1
      if [ "$dstate" -eq 1 ]; then
        action="clean"; reason="daemon pid $pid is not running"
      elif [ "$dstate" -eq 4 ]; then
        note="daemon pid $pid now belongs to another process; the preview is dead"
        if [ "$stale" -eq 1 ]; then action="remove"; reason="$note; older than max age (${age}s > ${maxage}s)"
        elif [ "$forceable" -eq 1 ]; then action="remove"; reason="$note; $lgone, --force past ${minage}s"
        else echo "$name: report: $note (dir kept until older than ${maxage}s, age ${age}s)"; exit 0; fi
      elif [ "$stale" -eq 1 ]; then
        action="stop+clean"; reason="older than max age (${age}s > ${maxage}s)"
      elif [ "$forceable" -eq 1 ]; then
        action="stop+clean"; reason="$lgone, --force past ${minage}s (age ${age}s)"
      elif [ -n "$lgone" ]; then
        if [ "$force" -eq 1 ]; then echo "$name: report: $lgone; --force grace not reached (age ${age}s < ${minage}s); kept"
        else echo "$name: report: $lgone (advisory; pass --force to stop+clean once older than ${minage}s); kept"; fi
        exit 0
      else
        if [ -n "$lp" ] && [ -n "$ls_rec" ]; then echo "$name: keep (launcher pid $lp alive, age ${age}s <= ${maxage}s)"
        else echo "$name: keep (legacy record without launcher fields; daemon alive, age ${age}s <= ${maxage}s)"; fi
        exit 0
      fi

      if [ "$dry" -eq 1 ]; then echo "$name: would $action ($reason)"; exit 0; fi
      if [ "$action" = remove ]; then out="$( ( cmd_remove_dead "$d" ) 2>&1 )"; rc=$?
      else out="$( ( cmd_clean "$d" ) 2>&1 )"; rc=$?; fi
      if [ "$rc" -eq 0 ]; then
        echo "$name: $action ($reason): ok"
      else
        echo "$name: $action ($reason): FAILED rc=$rc: $(printf '%s' "$out" | tail -n 1)"
        exit "$rc"
      fi
    ); rc=$?
    if [ "$rc" -eq 5 ]; then echo "$name: skip (locked)"; continue; fi
    if [ "$rc" -eq 4 ]; then worst=4; elif [ "$rc" -ne 0 ] && [ "$worst" -ne 4 ]; then worst=1; fi
  done
  [ "$n" -gt 0 ] || echo "no previews to sweep under $parent"
  return "$worst"
}

cmd_url() {
  local smoke port
  smoke="$(canonical_dir "${1:-${PREVIEW_DAEMON_DIR:-}}")" || exit $?
  NODE_BIN="$(resolve_node_dir)" || die "no Node.js found" 1
  port="$(rec "$smoke" port)" || die "preview.json has no port" 1
  echo "http://127.0.0.1:$port"
}

cmd_status() {
  local smoke pid port head listener rc health=down
  smoke="$(canonical_dir "${1:-${PREVIEW_DAEMON_DIR:-}}")" || exit $?
  NODE_BIN="$(resolve_node_dir)" || die "no Node.js found" 1
  [ -f "$smoke/preview.json" ] || die "no preview.json in $smoke" 1
  pid="$(rec "$smoke" pid)"; port="$(rec "$smoke" port)"; head="$(rec "$smoke" head)"
  pid_ownership "$pid" "$smoke"; rc=$?
  listener="$(port_listener_pids "$port" | head -1)"
  curl -fsS --max-time 3 "http://127.0.0.1:$port/health" >/dev/null 2>&1 && health=ok
  echo "smoke:    $smoke"
  echo "pid:      $pid ($([ "$rc" -eq 0 ] && echo alive || echo "not running or not ours"))"
  echo "port:     $port (listener pid: ${listener:-none})"
  echo "head:     $head"
  echo "health:   $health"
  [ "$rc" -eq 0 ] && [ "$listener" = "$pid" ] && [ "$health" = ok ]
}

# State for the EXIT/INT/TERM trap armed by cmd_start.
SMOKE_G=''
PID_G=''
START_OK=0
RESTART_DIR=''

cleanup_start() {
  [ "$START_OK" = 1 ] && return 0
  [ -n "$SMOKE_G" ] || return 0
  local i=0
  if [ -n "$PID_G" ] && pid_ownership "$PID_G" "$SMOKE_G"; then
    kill -TERM "$PID_G" 2>/dev/null || true
    while [ "$i" -lt 50 ] && kill -0 "$PID_G" 2>/dev/null; do sleep 0.2; i=$((i + 1)); done
  fi
  # A survivor of SIGTERM keeps the dir (and token) so it can be inspected and
  # stopped; never delete the directory under a live process.
  if [ -n "$PID_G" ] && kill -0 "$PID_G" 2>/dev/null; then
    echo "preview-daemon: pid $PID_G survived SIGTERM; leaving $SMOKE_G in place" >&2
  elif [ -z "$RESTART_DIR" ]; then
    rm -rf -- "$SMOKE_G"
    remove_registry_entry "$SMOKE_G"
  fi
}

# ALLOWLIST of top-level keys a --config-patch may set (fail closed, #9189). A
# denylist beside a growing config schema is the false-safety shape: every new
# escape key (noAuth, *SkipPermissions, externalUrl, mcpServers, *Binary ...)
# would be silently allowed. Add a key here only with a reason (see usage text).
ALLOWED_KEYS="providers provider model"
# Fields a providers.anthropicCompatible entry may set. apiKeyEnv, credentialsKey
# (credentials) and modelDiscovery (network discovery against the endpoint) are
# deliberately absent: a keyless smoke stub needs neither.
ALLOWED_ENTRY_FIELDS="id label baseUrl defaultModel models pricing contextWindow"

# Create the fixed config, or validate a patch/restart config with one schema.
# On restart, strip only verified script-owned values before the patch allowlist.
# A patch must be readable, valid JSON, a plain object, with only allowlisted
# top-level keys, and only allowlisted fields on each provider entry. Every refusal
# names its cause (the offending key, field or entry index) on stderr, exit 2.
check_patch() {
  [ "${2:-patch}" = create ] || [ -f "$1" ] || die "config file not found: $1" 2
  "$NODE_BIN/node" -e '
    const fs = require("fs")
    const [, f, allowed, ALLOWED_ENTRY, mode, smoke, token, port, stubAcp, nodeBin, root, banned, registry] = process.argv
    const base = (t, p) => ({ apiToken: t, port: Number(p), host: "127.0.0.1", tunnel: "none",
      cwd: smoke + "/fixture", workspaceRoots: [smoke + "/fixture"],
      sessionCi: { watch: false }, controlRoomRunnerIncludeGithub: false })
    if (mode === "create") {
      fs.writeFileSync(f, JSON.stringify(base(token, port), null, 2) + "\n", { mode: 0o600 })
      fs.writeFileSync(smoke + "/.preview-origin.json", JSON.stringify({ apiToken: token, stubAcp: stubAcp === "1" }), { mode: 0o600 })
      process.exit(0)
    }
    let v
    try { v = JSON.parse(require("fs").readFileSync(f, "utf8")) }
    catch (e) { console.error("preview-daemon: --config-patch is not valid JSON: " + e.message); process.exit(2) }
    if (v === null || typeof v !== "object" || Array.isArray(v)) {
      console.error("preview-daemon: --config-patch must be a JSON object"); process.exit(2) }
    const validated = structuredClone(v)
    const isObj = x => x !== null && typeof x === "object" && !Array.isArray(x)
    const refuse = m => { console.error("preview-daemon: REFUSING " + (mode === "restart" ? "restart config" : "--config-patch") + ": " + m); process.exit(2) }
    if (mode === "restart") {
      try {
        const origin = JSON.parse(fs.readFileSync(smoke + "/.preview-origin.json", "utf8"))
        const rec = JSON.parse(fs.readFileSync(smoke + "/preview.json", "utf8"))
        if (!isObj(origin) || Object.keys(origin).sort().join(" ") !== "apiToken stubAcp" ||
            typeof origin.apiToken !== "string" || !/^[0-9a-f]{48}$/.test(origin.apiToken) ||
            typeof origin.stubAcp !== "boolean") refuse("invalid origin marker")
        if (!Number.isSafeInteger(rec.pid) || rec.pid <= 1 || !Number.isInteger(rec.port) ||
            rec.port < 1 || rec.port > 65535 || banned.split(" ").map(Number).includes(rec.port) ||
            rec.configDir !== smoke + "/config" || rec.fixture !== smoke + "/fixture") refuse("invalid preview record")
        const creation = JSON.parse(fs.readFileSync(registry + "/" + require("path").basename(smoke) + ".json", "utf8"))
        if (creation.tokenHash !== require("crypto").createHash("sha256").update(origin.apiToken).digest("hex") ||
            creation.stubAcp !== origin.stubAcp) refuse("origin does not match creation record")
        // An interrupted restart may have published either generation of the
        // record/config port. Both must independently satisfy the port rules.
        if (!Number.isInteger(v.port) || v.port < 1 || v.port > 65535 ||
            banned.split(" ").map(Number).includes(v.port)) refuse("changed script-owned key: port")
        const fixed = base(origin.apiToken, v.port)
        for (const k of Object.keys(fixed)) {
          if (JSON.stringify(v[k]) !== JSON.stringify(fixed[k])) refuse("changed script-owned key: " + k)
          delete v[k]
        }
        if (isObj(v.providers) && "acp" in v.providers) {
          const fixture = root + "/packages/server/tests/fixtures/fake-acp-agent.js"
          const expected = [{ id: "smoke-acp", label: "Smoke ACP stub", command: nodeBin + "/node", args: [fixture] }]
          if (!origin.stubAcp || JSON.stringify(v.providers.acp) !== JSON.stringify(expected) || !fs.statSync(fixture).isFile())
            refuse("ACP must be the script-owned fixture")
          delete v.providers.acp
        }
      } catch (e) { refuse(e.message) }
    }
    const ok = allowed.split(" ")
    const bad = Object.keys(v).filter(k => !ok.includes(k))
    if (bad.length) refuse("key(s) not in the allowlist (" + ok.join(", ") + "): " + bad.join(", "))
    if ("provider" in v && typeof v.provider !== "string") refuse("provider must be a string")
    if ("model" in v && typeof v.model !== "string") refuse("model must be a string")
    if ("providers" in v) {
      if (!isObj(v.providers)) refuse("providers must be an object")
      const pk = Object.keys(v.providers).filter(k => k !== "anthropicCompatible")
      if (pk.length) refuse("providers may only contain anthropicCompatible, not: " + pk.join(", "))
      const list = v.providers.anthropicCompatible
      if (list !== undefined && !Array.isArray(list)) refuse("providers.anthropicCompatible must be an array")
      const fields = ALLOWED_ENTRY.split(" ")
      for (const [n, e] of (list || []).entries()) {
        if (!isObj(e)) refuse("providers.anthropicCompatible[" + n + "] must be an object")
        const xs = Object.keys(e).filter(k => !fields.includes(k))
        if (xs.length) refuse("providers.anthropicCompatible[" + n + "] field(s) not in the entry allowlist (" + fields.join(", ") + "): " + xs.join(", "))
      }
    }
    if (mode === "restart") process.stdout.write(JSON.stringify(validated))' \
    "$1" "$ALLOWED_KEYS" "$ALLOWED_ENTRY_FIELDS" "${2:-patch}" "${3:-}" "${4:-}" "${5:-}" "${6:-}" "$NODE_BIN" "$ROOT" "$BANNED_PORTS" "$REGISTRY_DIR" || exit 2
}

# restoreState reads exactly the primary and .bak (temps are swept, never
# restored). Validate BOTH before stop, even if the primary is currently valid.
# This intentionally supports ordinary fixture sessions, not retained container,
# native-resume or custom sandbox launch contracts: recreate those previews.
# shellcheck disable=SC2016 # JavaScript template literals are not shell expansions
check_state() {
  env -i HOME="$1/home" PATH="$NODE_BIN:/usr/bin:/bin:/usr/sbin:/sbin" \
  CHROXY_CONFIG_DIR="$1/config" CHROXY_DISABLE_KEYCHAIN=1 CHROXY_CRED_DISABLE_KEYCHAIN=1 \
  "$NODE_BIN/node" -e '
    const fs=require("fs"), path=require("path"), {pathToFileURL}=require("url")
    const {gunzipSync}=require("zlib"), {createHash}=require("crypto")
    const [, smoke, config, root, expected]=process.argv, cfg=JSON.parse(config)
    const object=v=>v!==null && typeof v==="object" && !Array.isArray(v)
    const builtins=["claude-cli","claude-sdk","claude-tui","claude-channel","claude-byok",
      "deepseek","ollama","gemini","gemini-byok","gemini-acp","codex","codex-appserver"]
    const providers=new Set(builtins.concat(Object.values(cfg.providers||{}).flat().map(p=>p.id)))
    const string=v=>typeof v==="string", boolean=v=>typeof v==="boolean"
    const number=v=>typeof v==="number" && Number.isFinite(v)
    const count=v=>Number.isSafeInteger(v) && v>=0
    const nullable=check=>v=>v===null || check(v)
    const array=check=>v=>Array.isArray(v) && v.every(check)
    const record=check=>v=>object(v) && Object.values(v).every(check)
    const shape=checks=>v=>object(v) && Object.entries(v).every(([k,x])=>Object.hasOwn(checks,k) && checks[k](x))
    const usage=shape({inputTokens:count,outputTokens:count,cacheReadTokens:count,
      cacheCreationTokens:count,costUsd:number,turnsBilled:count,costApproximate:boolean})
    // Mirrors _serializeSessionEntry + serializePerSessionSettings, including
    // informational fields. The serializer-backed regression exercises this schema.
    const fields={}
    for(const k of `id name nameOrigin model bootedModel sdkSessionId conversationId provider agentCommId
      lastReportedCostSessionId scheduledTaskId sessionPreamble promptEvaluatorSkipPattern`.split(/\s+/)) fields[k]=nullable(string)
    for(const k of `messageCounter createdAt inputAttemptSeq inputAttemptReservedThrough
      historyLastSeq seqReservedThrough`.split(/\s+/)) fields[k]=count
    // A session with no recorded activity serializes lastActivityAt as null.
    fields.lastActivityAt=nullable(count)
    for(const k of `sandbox conversationPersisted turnInFlight promptEvaluator chroxyContextHint
      stdinForwardingDisabled costThresholdNotified`.split(/\s+/)) fields[k]=boolean
    for(const k of `cwd worktreePath worktreeRepoDir worktreeOrigin permissionMode preferredPermissionMode codexSandbox`.split(/\s+/)) fields[k]=nullable(string)
    for(const k of `nativeResume sandboxSettings environmentCwd environmentId containerId containerUser containerCliPath`.split(/\s+/)) fields[k]=v=>v===null
    Object.assign(fields,{
      agentConnection:nullable(object), history:array(object), disabledMcpServers:array(string),
      cumulativeUsage:nullable(usage), sessionBudget:shape({cost:number}), lastReportedCost:nullable(number),
      billingByConversation:record(shape({source:nullable(string),billingClass:nullable(string),monthlyAmbiguous:boolean})),
      pendingFollowUps:array(v=>object(v) && string(v.id) && string(v.text)),
      continuationSeed:shape({text:string,messagesIncluded:count,messagesTotal:count,bytes:count,
        name:nullable(string),archivedAt:nullable(number),claimed:boolean}),
      declaredStatus:shape({state:string,summary:string,next:string,blockedOn:string,etaMinutes:number,
        decision:string,updatedAt:count,source:string}),
      decisionActivity:shape({startedAt:count,endedAt:count}),
      failedRestore:shape({code:string,message:string,failureId:string,acknowledged:boolean})
    })
    const top={version:v=>v===1,timestamp:count,sessions:array(object),costs:record(number),
      budgetWarned:array(string),budgetExceeded:array(string),budgetPaused:array(string)}
    let file="", field="JSON"
    const fail=message=>{throw Error(message)}
    ;(async()=>{
      // Use the server list when its build/dependencies are available. A fresh
      // checkout without them keeps a smaller explicit, fail-closed policy.
      let modes=new Set(["approve","acceptEdits","plan"])
      try {
        const {ALLOWED_PERMISSION_MODE_IDS}=await import(pathToFileURL(root+"/packages/server/src/handler-utils.js"))
        modes=new Set([...modes].filter(m=>ALLOWED_PERMISSION_MODE_IDS.has(m)))
      } catch { /* build may not exist yet; never widen the fallback */ }
      const fixture=fs.realpathSync(smoke+"/fixture"), out={}
      const contained=v=>{
        if(typeof v!=="string" || !path.isAbsolute(v) || /[\x00-\x1f\x7f]/.test(v)) fail("expected absolute fixture directory")
        const real=fs.realpathSync(v)
        if((real!==fixture && !real.startsWith(fixture+path.sep)) || !fs.statSync(real).isDirectory())
          fail("directory escapes preview fixture")
      }
      const session=(saved,prefix)=>{
          const at=k=>{field=prefix+"."+k}
          at("entry"); if(!object(saved)) fail("expected session object")
          for(const [k,v] of Object.entries(saved)){
            at(k)
            if(!Object.hasOwn(fields,k)) fail("unknown session field")
            if(!fields[k](v)) fail("invalid session field shape")
          }
          at("cwd"); contained(saved.cwd)
          for(const k of ["worktreePath","worktreeRepoDir","worktreeOrigin"]){
            at(k); if(saved[k]!=null) contained(saved[k])
          }
          for(const k of ["permissionMode","preferredPermissionMode"]){
            at(k); if(k in saved && !modes.has(saved[k])) fail("permission mode not allowed in preview")
          }
          at("provider"); if(saved.provider!=null && !providers.has(saved.provider)) fail("provider not registered in preview")
          // These nested launch contracts can carry paths, commands or broader
          // authority. start does not configure them; only absent/null is safe.
          for(const k of ["nativeResume","sandboxSettings","environmentCwd","environmentId","containerId","containerUser","containerCliPath"]){
            at(k); if(saved[k]!=null) fail("launch contract not allowed in preview")
          }
          at("agentConnection")
          if(saved.agentConnection!=null && (!object(saved.agentConnection) || saved.agentConnection.provenance?.source!=="legacy"))
            fail("configured connection not allowed in preview")
          at("codexSandbox")
          if(saved.codexSandbox!=null && !["read-only","workspace-write"].includes(saved.codexSandbox)) fail("sandbox mode not allowed in preview")
          at("sandbox"); if("sandbox" in saved && typeof saved.sandbox!=="boolean") fail("expected boolean")
          for(const k of ["sdkSessionId","conversationId"]){
            at(k); if(saved[k]!=null && (typeof saved[k]!=="string" || !/^[A-Za-z0-9_-]+$/.test(saved[k]))) fail("invalid resume id")
          }
      }
      for(const name of ["session-state.json","session-state.json.bak"]){
        file=smoke+"/config/"+name; field="JSON"
        if(!fs.existsSync(file)) continue
        const state=JSON.parse(fs.readFileSync(file,"utf8"))
        if(!object(state)) fail("expected state object")
        for(const [k,v] of Object.entries(state)){
          field=k
          if(!Object.hasOwn(top,k)) fail("unknown state field")
          if(!top[k](v)) fail("invalid state field shape")
        }
        field="sessions"; if(!Array.isArray(state.sessions)) fail("expected array")
        for(const [i,saved] of state.sessions.entries()) session(saved,"sessions["+i+"]")
        out[name]=state
      }
      // Archive saved entries reach the same restore path as live state. Hash
      // the compressed bytes we checked, then compare the complete post-stop
      // roster just before launch (including later additions/deletions).
      const archiveDir=smoke+"/config/archive", archives={}
      const prior=expected ? JSON.parse(expected) : null
      const names=fs.existsSync(archiveDir) ? fs.readdirSync(archiveDir).filter(n=>n.endsWith(".json.gz")).sort() : []
      const maxFileBytes=32*1024*1024, maxArchiveBytes=256*1024*1024, maxRecords=2000
      if(names.length>maxRecords){
        file=archiveDir+"/"+names[maxRecords]; field="compressed size"
        fail("archive record count exceeds "+maxRecords)
      }
      // Bound the entire roster before reading compressed bytes, then check
      // the opened files too so a replacement cannot bypass the size budget.
      const checkSize=(size,total)=>{
        if(size>maxFileBytes) fail("compressed archive exceeds 32 MiB per-file limit")
        if(total+size>maxArchiveBytes) fail("compressed archives exceed 256 MiB aggregate limit")
        return total+size
      }
      let bytes=0
      for(const name of names){
        file=archiveDir+"/"+name; field="compressed size"
        bytes=checkSize(fs.lstatSync(file).size,bytes)
      }
      bytes=0
      for(const name of names){
        file=archiveDir+"/"+name; field="compressed size"
        const fd=fs.openSync(file,"r")
        let compressed
        try {
          bytes=checkSize(fs.fstatSync(fd).size,bytes)
          compressed=fs.readFileSync(fd)
        } finally {fs.closeSync(fd)}
        field="saved"
        archives[name]=createHash("sha256").update(compressed).digest("hex")
        if(prior && archives[name]!==prior[name]) fail("archive changed after validation; aborting without launching")
        const entry=JSON.parse(gunzipSync(compressed,{maxOutputLength:128*1024*1024}).toString("utf8"))
        if(!object(entry)) fail("expected archive object")
        session(entry.saved,"saved")
      }
      if(prior) for(const name of Object.keys(prior)) if(!(name in archives)){
        file=archiveDir+"/"+name; field="saved"; fail("archive removed after validation; aborting without launching")
      }
      process.stdout.write(JSON.stringify({states:out,archives}))
    })().catch(e=>{console.error("preview-daemon: REFUSING restart state: "+file+" field "+field+": "+e.message);process.exit(2)})
  ' "$1" "$2" "$ROOT" "${3:-}" || exit 2
}

publish_state() {
  "$NODE_BIN/node" -e '
    const fs=require("fs"), crypto=require("crypto"), dir=process.argv[1]+"/config/"
    const {states}=JSON.parse(fs.readFileSync(0,"utf8"))
    for(const name of ["session-state.json","session-state.json.bak"]){
      const f=dir+name
      if(!(name in states)){fs.rmSync(f,{force:true});continue}
      const tmp=f+"."+crypto.randomBytes(16).toString("hex")
      try {
        fs.writeFileSync(tmp,JSON.stringify(states[name])+"\n",{mode:0o600,flag:"wx"})
        fs.renameSync(tmp,f)
      } finally {if(fs.existsSync(tmp))fs.unlinkSync(tmp)}
    }
  ' "$1"
}

cmd_restart() {
  [ $# -ge 1 ] && [ -n "$1" ] || usage
  RESTART_DIR="$(canonical_dir "$1")" || exit $?; shift
  # Restart accepts only the head assertion; overlays belong to a fresh start.
  if [ $# -gt 0 ]; then [ $# -eq 2 ] && [ "$1" = --expect-head ] || usage; fi
  cmd_start "$@"
}

cmd_start() {
  local expect_head='' head parent smoke port token cfg log pid timeout cli rc deadline patch='' stub_port='' stub_acp=0 acp_fixture='' validated_config='' validated_state='' archive_snapshot='' old_pid='' listener='' caller_umask
  caller_umask="$(umask)"
  umask 077
  while [ $# -gt 0 ]; do
    case "$1" in
      --expect-head) [ $# -ge 2 ] || usage; expect_head="$2"; shift 2 ;;
      --config-patch) [ $# -ge 2 ] || usage; patch="$2"; shift 2 ;;
      --stub-provider) [ $# -ge 2 ] || usage; stub_port="$2"; shift 2 ;;
      --stub-acp) stub_acp=1; shift ;;
      *) usage ;;
    esac
  done
  if [ -n "$stub_port" ]; then
    case "$stub_port" in ''|*[!0-9]*) die "--stub-provider needs a port number: $stub_port" 2 ;; esac
    [ "$stub_port" -ge 1 ] && [ "$stub_port" -le 65535 ] || die "--stub-provider port out of range: $stub_port" 2
  fi

  timeout="${PREVIEW_DAEMON_HEALTH_TIMEOUT:-60}"
  case "$timeout" in ''|*[!0-9]*) die "PREVIEW_DAEMON_HEALTH_TIMEOUT is not a number: $timeout" 2 ;; esac
  validate_port_override
  NODE_BIN="$(resolve_node_dir)" || die "no Node.js found (requires ^22.13.0 || >=23.4.0; set PREVIEW_DAEMON_NODE_DIR)" 1
  cli="${PREVIEW_DAEMON_CLI:-$ROOT/packages/server/src/cli.js}"
  [ -f "$cli" ] || die "daemon entry point not found: $cli" 1
  check_runtime "$cli" || exit 1
  [ -z "$patch" ] || check_patch "$patch"
  if [ -n "$RESTART_DIR" ]; then
    smoke="$RESTART_DIR"
    acquire_lock "$smoke"
    guard_removable "$smoke" 2
    validated_config="$(check_patch "$smoke/config/config.json" restart "$smoke")" || exit 2
    validated_state="$(check_state "$smoke" "$validated_config")" || exit 2
    # A valid override may name our own listener, which stop will free. Any
    # other occupied port must be refused while the old preview is still healthy.
    old_pid="$(rec "$smoke" pid)"
    if [ -n "${PREVIEW_DAEMON_PORT:-}" ]; then
      listener="$(port_listener_pids "$PREVIEW_DAEMON_PORT")"
      if [ -n "$listener" ]; then
        if [ "$listener" != "$old_pid" ] || ! pid_ownership "$old_pid" "$smoke"; then
          die "port $PREVIEW_DAEMON_PORT already has another listener; refusing" 2
        fi
      fi
      port="$PREVIEW_DAEMON_PORT"
    else
      port="$(pick_port)" || die "cannot select preview port" 1
    fi
  fi
  if [ "$stub_acp" -eq 1 ]; then
    acp_fixture="$ROOT/packages/server/tests/fixtures/fake-acp-agent.js"
    [ -f "$acp_fixture" ] || die "--stub-acp: fixture not found: $acp_fixture" 2
  fi
  head="$(git -C "$ROOT" rev-parse HEAD 2>/dev/null)" || die "cannot read git HEAD of $ROOT" 1
  if [ -n "$expect_head" ]; then
    case "$expect_head" in ''|*[!0-9a-fA-F]*) die "--expect-head must be a hex sha: $expect_head" 2 ;; esac
    [ "${#expect_head}" -ge 7 ] || die "--expect-head needs at least 7 hex chars" 2
    case "$head" in
      "$expect_head"*) ;;
      *) die "REFUSING: HEAD is $head, expected $expect_head" 3 ;;
    esac
    [ -z "$(git -C "$ROOT" status --porcelain --untracked-files=no 2>/dev/null)" ] \
      || die "REFUSING: HEAD matches but the tree has tracked modifications; the preview would not be $expect_head" 3
  fi

  [ -n "${HOME:-}" ] && [ -d "$HOME" ] || die "HOME is not a directory" 1
  local home_real; home_real="$(cd "$HOME" && pwd -P)"
  parent="${PREVIEW_DAEMON_PARENT:-$HOME/chroxy-previews}"
  validate_path_controls "$parent"
  case "$parent" in /*) ;; *) die "smoke path must be absolute" 2 ;; esac
  if [ -z "$RESTART_DIR" ]; then mkdir -p -- "$parent" || die "cannot create $parent" 1; fi
  parent="$(cd "$parent" && pwd -P)" || die "cannot enter $parent" 1
  case "$parent/" in
    "$home_real"/*) ;;
    *) die "scratch parent $parent is not under \$HOME ($home_real); Browse could not list it" 2 ;;
  esac

  if [ "${PREVIEW_DAEMON_SKIP_BUILD:-0}" != 1 ]; then
    echo "building protocol + dashboard at $head ..." >&2
    ( umask "$caller_umask"; cd "$ROOT" && PATH="$NODE_BIN:$PATH" npm run build -w @chroxy/protocol >&2 \
        && PATH="$NODE_BIN:$PATH" npm run build -w @chroxy/dashboard >&2 ) \
      || die "build failed" 1
  fi

  if [ -n "$RESTART_DIR" ]; then
    cmd_stop "$smoke" restart >&2
    guard_removable "$smoke" 2
    # The daemon may save and exit before we even sample its PID. Always read
    # its final state and shutdown archive drain after stop confirms it is gone.
    validated_state="$(check_state "$smoke" "$validated_config")" \
      || die "post-stop state validation failed; aborting without launching" 2
    archive_snapshot="$("$NODE_BIN/node" -e 'process.stdout.write(JSON.stringify(JSON.parse(require("fs").readFileSync(0,"utf8")).archives))' <<<"$validated_state")" || exit 2
    SMOKE_G="$smoke"
    publish_state "$smoke" <<<"$validated_state" || die "could not publish validated session state" 1
  fi
  # From here on, anything that goes wrong or interrupts us removes the scratch
  # dir for a fresh start, and stops the daemon we launched. Restart retains state.
  if [ -z "$RESTART_DIR" ]; then
    smoke="$(mktemp -d "$parent/${MARKER}XXXXXX")" || die "mktemp failed" 1
    SMOKE_G="$smoke"
    smoke="$(cd "$smoke" && pwd -P)" || die "cannot enter $smoke" 1
    SMOKE_G="$smoke"
    acquire_lock "$smoke"
    token="$("$NODE_BIN/node" -e 'process.stdout.write(require("crypto").randomBytes(24).toString("hex"))')" \
      || die "could not generate a token" 1
    "$NODE_BIN/node" -e '
      const fs=require("fs"), path=require("path"), crypto=require("crypto"), [,smoke,registry,token,stubAcp]=process.argv
      const s=fs.lstatSync(smoke)
      fs.writeFileSync(registry+"/"+path.basename(smoke)+".json", JSON.stringify({
        smoke, name:path.basename(smoke), dev:s.dev, ino:s.ino, uid:s.uid,
        createdAt:Date.now(), stubAcp:stubAcp === "1",
        tokenHash:crypto.createHash("sha256").update(token).digest("hex")
      }), {mode:0o600, flag:"wx"})' "$smoke" "$REGISTRY_DIR" "$token" "$stub_acp" || die "cannot record preview creation" 1
    mkdir -p "$smoke/config" "$smoke/home" "$smoke/tmp" "$smoke/fixture" "$smoke/bin" || die "mkdir failed" 1

    # shellcheck disable=SC2086 # git emits the whitespace-separated variable names to unset
    # Fixture repo: one committed file. Ambient GIT_DIR/GIT_WORK_TREE/GIT_INDEX_FILE/
    # GIT_CONFIG_PARAMETERS (git hooks, `rebase -x`) would aim these calls at the
    # CALLER's repo, so every repo-local variable git knows is unset first. The caller's git config (hooks, signing,
    # templates, identity) must not apply, so global/system config is switched off.
    # shellcheck disable=SC2030 # fixture HOME is intentionally subshell-local
    ( cd "$smoke/fixture" \
      && local_env="$(git rev-parse --local-env-vars)" && [ -n "$local_env" ] \
      && unset $local_env XDG_CONFIG_HOME \
      && export HOME="$smoke/home" GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null GIT_CONFIG_NOSYSTEM=1 \
      && git -c init.templateDir= init -q . \
      && echo "# preview fixture" > README.md \
      && git add README.md \
      && git -c core.hooksPath=/dev/null -c user.name=preview -c user.email=preview@localhost \
           -c commit.gpgsign=false commit -q --no-verify -m "fixture" ) \
      >/dev/null 2>&1 || die "could not create the fixture repo" 1

    # Node-only PATH dir: node (and npm/npx when present), nothing else.
    local t
    for t in node npm npx; do
      [ -e "$NODE_BIN/$t" ] && ln -s "$NODE_BIN/$t" "$smoke/bin/$t"
    done
    [ -x "$smoke/bin/node" ] || die "could not link node into $smoke/bin" 1
  fi

  # The port is chosen as late as possible, right before launch.
  if [ -z "$RESTART_DIR" ]; then
    port="$(pick_port)"; rc=$?
    [ "$rc" -eq 0 ] && [ -n "$port" ] || exit "$([ "$rc" -eq 2 ] && echo 2 || echo 1)"
  fi
  case "$port" in 8765) die "port 8765 selected; refusing" 2 ;; esac

  cfg="$smoke/config/config.json"
  if [ -n "$RESTART_DIR" ]; then
    "$NODE_BIN/node" -e '
      const fs = require("fs"), [, f, p] = process.argv, c = JSON.parse(fs.readFileSync(0, "utf8"))
      c.port = Number(p)
      const tmp = f + "." + require("crypto").randomBytes(16).toString("hex")
      try {
        fs.writeFileSync(tmp, JSON.stringify(c, null, 2) + "\n", { mode: 0o600, flag: "wx" })
        fs.renameSync(tmp, f)
      } finally { if (fs.existsSync(tmp)) fs.unlinkSync(tmp) }' "$cfg" "$port" <<<"$validated_config" \
      || die "could not update preview port" 1
  else
    ( umask 077
      check_patch "$cfg" create "$smoke" "$token" "$port" "$stub_acp" ) \
      || die "could not write config.json" 1
  fi
  chmod 600 "$cfg"

  # Overlay: deep-merge the (already validated) patch, then the stub provider.
  # Written through a temp file in the same 0600 dir, then renamed and re-chmodded.
  if [ -n "$patch" ] || [ -n "$stub_port" ] || [ "$stub_acp" -eq 1 ]; then
    ( umask 077
      "$NODE_BIN/node" -e '
        const fs = require("fs")
        const [, cfg, patch, stub, acpFixture, acpNode] = process.argv
        const isObj = v => v !== null && typeof v === "object" && !Array.isArray(v)
        const merge = (a, b) => { for (const k of Object.keys(b)) {
          if (k === "__proto__") continue
          a[k] = isObj(a[k]) && isObj(b[k]) ? merge(a[k], b[k]) : b[k] } return a }
        const c = JSON.parse(fs.readFileSync(cfg, "utf8"))
        if (patch) merge(c, JSON.parse(fs.readFileSync(patch, "utf8")))
        if (stub) {
          c.providers = isObj(c.providers) ? c.providers : {}
          const list = Array.isArray(c.providers.anthropicCompatible) ? c.providers.anthropicCompatible : []
          c.providers.anthropicCompatible = list.filter(e => !e || e.id !== "smoke-stub").concat([{
            id: "smoke-stub", label: "smoke-stub", baseUrl: "http://127.0.0.1:" + stub,
            defaultModel: "stub", models: ["stub"] }])
        }
        if (acpFixture) {
          c.providers = isObj(c.providers) ? c.providers : {}
          const list = Array.isArray(c.providers.acp) ? c.providers.acp : []
          c.providers.acp = list.filter(e => !e || e.id !== "smoke-acp").concat([{
            id: "smoke-acp", label: "Smoke ACP stub", command: acpNode, args: [acpFixture] }])
        }
        fs.writeFileSync(cfg + ".tmp", JSON.stringify(c, null, 2) + "\n", { mode: 0o600 })
        fs.renameSync(cfg + ".tmp", cfg)' "$cfg" "$patch" "$stub_port" "$acp_fixture" "$NODE_BIN/node" ) \
      || die "could not apply the config overlay" 1
    chmod 600 "$cfg"
  fi

  # Revalidate after stop/build/writes. Opening the checked log once and retaining
  # its FD avoids a later shell redirect following a replaced pathname.
  log="$smoke/daemon.log"
  verify_creation "$smoke"
  [ -z "$RESTART_DIR" ] || guard_removable "$smoke" 2
  exec 3>"$log" || die "cannot open preview log" 1
  verify_creation "$smoke"
  if [ -n "$RESTART_DIR" ]; then
    check_state "$smoke" "$validated_config" "$archive_snapshot" >/dev/null || exit 2
  fi
  # The allowlist. `env -i` empties the environment; only these names exist in
  # the daemon. Do NOT turn this into an `env -u` denylist (#8305).
  nohup env -i \
    HOME="$smoke/home" \
    USER="${USER:-preview}" \
    TERM="${TERM:-dumb}" \
    LANG="${LANG:-en_US.UTF-8}" \
    TMPDIR="$smoke/tmp" \
    PATH="$smoke/bin:/usr/bin:/bin:/usr/sbin:/sbin" \
    CHROXY_CONFIG_DIR="$smoke/config" \
    CHROXY_DISABLE_KEYCHAIN=1 \
    CHROXY_CRED_DISABLE_KEYCHAIN=1 \
    "$NODE_BIN/node" "$cli" start -c "$cfg" --tunnel none --skip-checks --no-supervisor --host 127.0.0.1 \
    </dev/null >&3 2>&1 3>&- &
  pid=$!
  exec 3>&-
  PID_G="$pid"

  fail_start() {
    echo "preview-daemon: start failed: $1" >&2
    echo "--- last log lines ---" >&2
    tail -n 20 "$log" 2>/dev/null | sed -E 's/[0-9a-f]{32,}/<redacted>/g' >&2
    exit 1   # the EXIT trap stops our daemon; restart retains the home
  }

  # Record the attempt before health checks so a failed restart remains
  # stoppable/retryable with a port consistent with config.json.
  # Launcher identity for `sweep` (#8742): the process that ran this script, plus its
  # start time so a reused PID is not mistaken for it. Omitted when ps cannot say.
  local launcher_pid launcher_started
  launcher_pid="${PREVIEW_DAEMON_LAUNCHER_PID:-$PPID}"
  case "$launcher_pid" in ''|*[!0-9]*) launcher_pid='' ;; esac
  launcher_started=''
  [ -z "$launcher_pid" ] || launcher_started="$(proc_lstart "$launcher_pid")"
  [ -n "$launcher_started" ] || launcher_pid=''
  "$NODE_BIN/node" -e '
    const [, out, pid, port, configDir, fixture, head, startedAt, lpid, lstart] = process.argv
    const rec = { pid: Number(pid), port: Number(port), configDir, fixture, head, started_at: Number(startedAt) }
    if (lpid && lstart) { rec.launcher_pid = Number(lpid); rec.launcher_started = lstart }
    const fs=require("fs"), tmp=out+"."+require("crypto").randomBytes(16).toString("hex")
    try {
      fs.writeFileSync(tmp, JSON.stringify(rec, null, 2) + "\n", {mode:0o600, flag:"wx"})
      fs.renameSync(tmp,out)
    } finally { if(fs.existsSync(tmp)) fs.unlinkSync(tmp) }' \
    "$smoke/preview.json" "$pid" "$port" "$smoke/config" "$smoke/fixture" "$head" "$(date +%s)" "$launcher_pid" "$launcher_started" \
    || fail_start "could not write preview.json"

  deadline=$((SECONDS + timeout))
  until curl -fsS --max-time 2 "http://127.0.0.1:$port/health" >/dev/null 2>&1; do
    kill -0 "$pid" 2>/dev/null || fail_start "daemon exited before /health answered"
    [ "$SECONDS" -lt "$deadline" ] || fail_start "/health did not answer within ${timeout}s"
    sleep 0.2
  done

  # Assertion 1: the daemon opened OUR config root.
  grep -qF "Config/state root: $smoke/config" "$log" \
    || fail_start "log does not name Config/state root: $smoke/config"
  # Assertion 2: not the production port, and it is the one we picked.
  is_banned_port "$port" && fail_start "port $port is reserved"
  # Assertion 3: the listener on the port is the process we launched ($!).
  local listeners; listeners="$(port_listener_pids "$port")"
  [ "$listeners" = "$pid" ] \
    || fail_start "listener on :$port is [${listeners:-none}], not the launched pid $pid"

  START_OK=1
  echo "SMOKE=$smoke"
  echo "URL=http://127.0.0.1:$port"
  echo "HEAD=$head"
}

trap 'cleanup_start; release_lock' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
# Control characters are refused even in currently unused path overrides.
# shellcheck disable=SC2030,SC2031 # fixture HOME export is deliberately subshell-local
for path_input in "${HOME:-}" "${PREVIEW_DAEMON_PARENT:-}" "${PREVIEW_DAEMON_DIR:-}"; do
  validate_path_controls "$path_input"
done
case "${1:-}" in
  restart|url|status|stop|clean) [ -z "${PREVIEW_DAEMON_DIR:-}" ] || validate_path_spelling "$PREVIEW_DAEMON_DIR" ;;
esac

case "${1:-}" in
  start|restart|url|status|stop|clean|sweep) preflight ;;
esac
case "${1:-}" in
  start)  shift; cmd_start "$@" ;;
  restart) shift; cmd_restart "$@" ;;
  url)    shift; cmd_url "$@" ;;
  status) shift; cmd_status "$@" ;;
  stop)   shift; cmd_stop "$@" ;;
  clean)  shift; cmd_clean "$@" ;;
  sweep)  shift; cmd_sweep "$@" ;;
  *)      usage ;;
esac
