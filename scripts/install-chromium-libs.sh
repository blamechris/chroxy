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
# chromium-missing-libs.mjs, run as a real argv so a path with spaces works; only
# an explicit override is word-split).
#
# LISTER CONTRACT: stdout is the missing packages, one per line, then a FINAL
# line exactly `OK <N>` (N >= 1, packages checked), exit 0; or exit non-zero
# (2) when it cannot determine them. This script requires the marker, because a
# lister that exits 0 without running (an entry-point guard reading false, a
# truncated process) prints nothing, and nothing must not read as "nothing is
# missing" (#7503's shape).
#
# Exit: 0 installed or nothing to install; 1 lister failed or violated its
# contract, or apt failed twice.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
if [ -n "${CHROMIUM_MISSING_LIBS_CMD:-}" ]; then
  lister="$CHROMIUM_MISSING_LIBS_CMD"
  # shellcheck disable=SC2206 # deliberate word-splitting of the seam override
  lister_argv=($lister)
else
  lister_argv=(node "$here/chromium-missing-libs.mjs")
  lister="${lister_argv[*]}"
fi
if [ "${#lister_argv[@]}" -eq 0 ]; then
  echo "::error::CHROMIUM_MISSING_LIBS_CMD is set but names no command; refusing to guess what is missing"
  exit 1
fi

# Not piped, and checked explicitly: the assignment's status IS the lister's.
# A lister that fails (rc 2: no nativeDeps.js, unknown distro, empty list, no
# dpkg-query) or crashes after printing part of a list must stop this step, never
# read as "nothing missing" and never feed a partial list to apt
# (docs/false-safety-guards.md: "cannot check this" is not "nothing to check").
if ! missing="$("${lister_argv[@]}")"; then
  echo "::error::chromium-missing-libs lister failed (${lister}); refusing to guess what is missing"
  exit 1
fi

# The last line must be the success marker; it is not a package.
last="${missing##*$'\n'}"
if ! [[ "$last" =~ ^OK\ [1-9][0-9]*$ ]]; then
  echo "::error::chromium-missing-libs lister did not end with an 'OK <N>' marker (${lister}); it may not have run, refusing to treat that as nothing missing"
  exit 1
fi
if [ "$last" = "$missing" ]; then missing=""; else missing="${missing%$'\n'*}"; fi

if [ -z "$missing" ]; then
  echo "No chromium system libraries missing; skipping apt entirely."
  exit 0
fi

# Every line before the marker must be a package name (#9505). Only the LAST line
# was checked above, so a second `OK 5`, a `-o Dpkg::Options::=...` or a line with
# whitespace would otherwise reach `apt-get install` as an argument. This is the
# lister's own grammar, chromium-missing-libs.mjs PACKAGE_NAME, spelled for bash;
# chromium-missing-libs.test.mjs feeds one table to both so they cannot drift.
# A blank line is rejected too: the lister never prints one, so a blank means the
# output is not what the contract describes, and skipping it silently would hide
# that. (The whole list being empty is the no-packages case, handled above.)
# LC_COLLATE=C so [a-z] cannot match uppercase under a locale-aware collation.
LC_COLLATE=C
package_re='^[a-z0-9][a-z0-9+.-]+(:[a-z0-9-]+)?$'
pkgs=()
# A read loop, not `mapfile`: bash 3.2 (macOS, where the harness also runs) has none.
while IFS= read -r line; do
  if ! [[ "$line" =~ $package_re ]]; then
    echo "::error::chromium-missing-libs lister printed a line that is not a package name: '${line}' (${lister}); refusing to pass it to apt-get"
    exit 1
  fi
  pkgs+=("$line")
done <<< "$missing"

echo "Missing chromium system libraries:"
echo "$missing"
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
