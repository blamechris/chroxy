#!/usr/bin/env bash
#
# install-chromium-libs.sh — install the chromium system libraries that are
# MISSING, and run no apt command at all when none are (#9487).
#
# This is the body of the Dashboard Smoke job's "Install missing chromium
# system libraries" step. It lives in a script, not inline YAML, because its two
# guards are the point of the change and YAML shell is reachable by no test
# (#7646): the skip-apt-when-nothing-is-missing branch, and the refusal to read
# "the lister failed" as "nothing is missing". scripts/__tests__/
# install-chromium-libs.test.sh drives both with fake apt/sudo/timeout on PATH.
#
# Why apt is skipped: a slow mirror (27 kB/s, twice on 2026-12-04) spent the
# job's whole 15 minutes in `apt-get`. `apt-get update` is a mirror round trip
# too, so with nothing missing it does not run either.
#
# Budget: two attempts of (update 60 s + install 150 s), each under `timeout`,
# is at most 420 s, inside the step's 8 minutes.
#
# Seam: CHROMIUM_MISSING_LIBS_CMD is the lister (default: the sibling
# chromium-missing-libs.mjs). It prints missing packages one per line, and exits
# non-zero (2) when it cannot determine them.
#
# Exit: 0 installed or nothing to install; 1 lister failed or apt failed twice.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
lister="${CHROMIUM_MISSING_LIBS_CMD:-node $here/chromium-missing-libs.mjs}"
# shellcheck disable=SC2206 # deliberate word-splitting of the seam command
lister_argv=($lister)

# Not piped, and checked explicitly: the assignment's status IS the lister's.
# A lister that fails (rc 2: no nativeDeps.js, unknown distro, empty list, no
# dpkg-query) or crashes after printing part of a list must stop this step, never
# read as "nothing missing" and never feed a partial list to apt
# (docs/false-safety-guards.md: "cannot check this" is not "nothing to check").
if ! missing="$("${lister_argv[@]}")"; then
  echo "::error::chromium-missing-libs lister failed (${lister}); refusing to guess what is missing"
  exit 1
fi

if [ -z "$missing" ]; then
  echo "No chromium system libraries missing; skipping apt entirely."
  exit 0
fi

echo "Missing chromium system libraries:"
echo "$missing"
# A read loop, not `mapfile`: bash 3.2 (macOS, where the harness also runs) has none.
pkgs=()
while IFS= read -r line; do [ -n "$line" ] && pkgs+=("$line"); done <<< "$missing"
export DEBIAN_FRONTEND=noninteractive
for attempt in 1 2; do
  if timeout -k 10 60 sudo apt-get update \
    && timeout -k 10 150 sudo apt-get install -y --no-install-recommends "${pkgs[@]}"; then
    exit 0
  fi
  echo "apt attempt $attempt failed or timed out"
done
echo "::error::could not install the missing chromium system libraries"
exit 1
