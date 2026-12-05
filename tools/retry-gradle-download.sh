#!/usr/bin/env bash
set -euo pipefail

log=$(mktemp)
trap 'rm -f -- "$log"' EXIT
transient='(429|502|503|504)\b'
retryable() {
  grep -Eq "Received status code $transient" "$log" && return 0
  # Plugin resolution can hide the repository status in the final error. Gradle --info logs the HTTP request.
  grep -Fq 'could not resolve plugin artifact' "$log" &&
    grep -Eq "Failed to get resource: (GET|HEAD)\. \[HTTP (HTTP/[^ ]+ )?$transient" "$log"
}
for attempt in 1 2 3; do
  if "$@" 2>&1 | tee "$log"; then exit 0; else status=$?; fi
  if (( attempt == 3 )) || ! retryable; then
    exit "$status"
  fi
  sleep "$((45 * attempt))"
done
