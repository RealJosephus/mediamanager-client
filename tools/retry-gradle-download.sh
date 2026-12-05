#!/usr/bin/env bash
set -euo pipefail

log=$(mktemp)
trap 'rm -f -- "$log"' EXIT
for attempt in 1 2 3; do
  if "$@" 2>&1 | tee "$log"; then exit 0; else status=$?; fi
  if (( attempt == 3 )) || ! grep -Eq 'Received status code (429|502|503|504)\b' "$log"; then
    exit "$status"
  fi
  sleep "$((45 * attempt))"
done
