#!/bin/bash
# Start the mock Chroxy server for Maestro E2E tests.
# Polls until the server is healthy, then returns.

set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
MOCK_SERVER="$SCRIPT_DIR/../mock-server.mjs"
PID_FILE="$SCRIPT_DIR/.mock-server.pid"
PORT="${MOCK_PORT:-9876}"
MAX_WAIT=10  # seconds

# Kill existing mock server if running
if [ -f "$PID_FILE" ]; then
  old_pid=$(cat "$PID_FILE")
  if kill -0 "$old_pid" 2>/dev/null; then
    # Verify PID belongs to the mock server (guard against PID reuse)
    cmdline=$(ps -p "$old_pid" -o args= 2>/dev/null || true)
    if echo "$cmdline" | grep -q 'mock-server.mjs'; then
      echo "[mock] Stopping existing mock server (PID $old_pid)"
      kill "$old_pid" 2>/dev/null || true
      sleep 0.5
    else
      echo "[mock] PID $old_pid is not mock server (stale PID file)"
    fi
  fi
  rm -f "$PID_FILE"
fi

# MOCK_BURST=12x1000 replays 12 sessions of 1000 entries after auth (#9925).
BURST_ARGS=()
if [ -n "${MOCK_BURST:-}" ]; then
  BURST_ARGS=(--burst "$MOCK_BURST")
fi

echo "[mock] Starting mock server on port $PORT..."
node "$MOCK_SERVER" --port "$PORT" ${BURST_ARGS[@]+"${BURST_ARGS[@]}"} &
echo $! > "$PID_FILE"

# Poll until healthy
for i in $(seq 1 $MAX_WAIT); do
  if curl -s "http://localhost:$PORT/" | grep -q '"status":"ok"'; then
    echo "[mock] Server ready (PID $(cat "$PID_FILE"))"
    exit 0
  fi
  sleep 1
done

echo "[mock] ERROR: Server failed to start within ${MAX_WAIT}s"
# Clean up
if [ -f "$PID_FILE" ]; then
  kill "$(cat "$PID_FILE")" 2>/dev/null || true
  rm -f "$PID_FILE"
fi
exit 1
