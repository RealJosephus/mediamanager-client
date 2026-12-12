#!/usr/bin/env bash
set -euo pipefail

# These dependencies come from Ubuntu. Runner images also register unrelated vendor repositories.
sources=/etc/apt/sources.list.d/ubuntu.sources
if [[ ! -s "$sources" ]]; then sources=/etc/apt/sources.list; fi
test -s "$sources"
if [[ ${1:-} == --playwright ]]; then
  shift
  # The Playwright installer runs apt-get under its own sudo. Scope the
  # runner's sources for that invocation and leave signature checks enabled.
  [[ ${GITHUB_ACTIONS:-} == true ]]
  config=$(sudo mktemp /etc/apt/apt.conf.d/99-mediamanager-XXXXXXXXXX)
  trap 'sudo rm -f -- "$config"' EXIT
  printf 'Dir::Etc::sourcelist "%s";\nDir::Etc::sourceparts "-";\nAcquire::Retries "3";\n' "$sources" \
    | sudo tee "$config" >/dev/null
  pnpm exec playwright install --with-deps "$@"
  exit
fi
apt=(sudo apt-get -o Dir::Etc::sourcelist="$sources" -o Dir::Etc::sourceparts=- -o Acquire::Retries=3)
"${apt[@]}" update -qq
"${apt[@]}" install -y "$@"
