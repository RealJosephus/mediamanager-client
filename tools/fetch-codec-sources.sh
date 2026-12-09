#!/usr/bin/env bash
set -euo pipefail

work=$1
manifest=$2
licenses=$3
while read -r name repository revision; do
  source_dir="$work/$name"
  if [[ ! -d "$source_dir/.git" ]]; then
    git init -q "$source_dir"
    git -C "$source_dir" remote add origin "https://github.com/$repository.git"
  fi
  if [[ $(git -C "$source_dir" rev-parse --verify HEAD 2>/dev/null || true) != "$revision" ]]; then
    git -C "$source_dir" fetch -q --depth 1 origin "$revision"
    git -C "$source_dir" checkout -q --detach FETCH_HEAD
  fi
  [[ $(git -C "$source_dir" rev-parse HEAD) == "$revision" ]]
  if [[ -f "$source_dir/.gitmodules" && ( "$name" == libplacebo || "$name" == freetype || "$name" == mbedtls ) ]]; then
    git -C "$source_dir" submodule update --init --recursive --depth 1
  fi
  mkdir -p "$licenses/$name"
  while IFS= read -r -d '' license_file; do
    rel="${license_file#"$source_dir"/}"
    dest_name="${rel//\//-}"
    cp "$license_file" "$licenses/$name/$dest_name"
  done < <(find "$source_dir" -maxdepth 2 \( -name .git -o -name test -o -name tests \) -prune -o \
    -type f \( -iname 'copying*' -o -iname 'license*' -o -iname 'copyright*' -o -iname 'notice*' \) -print0)
done < <(jq -r 'to_entries[] | [.key,.value.repository,.value.commit] | @tsv' "$manifest")
