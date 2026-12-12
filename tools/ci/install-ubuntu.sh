#!/usr/bin/env bash
set -euo pipefail

# These dependencies come from Ubuntu. Runner images also register unrelated vendor repositories.
sources=/etc/apt/sources.list.d/ubuntu.sources
if [[ ! -s "$sources" ]]; then sources=/etc/apt/sources.list; fi
test -s "$sources"
apt=(sudo apt-get -o Dir::Etc::sourcelist="$sources" -o Dir::Etc::sourceparts=- -o Acquire::Retries=3)
"${apt[@]}" update -qq
"${apt[@]}" install -y "$@"
