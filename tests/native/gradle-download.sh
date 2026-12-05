#!/usr/bin/env bash
set -euo pipefail

root=$(cd "$(dirname "$0")/../.." && pwd)
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
cd "$work"
cat > build <<'EOF'
#!/usr/bin/env bash
read -r attempt < count
echo "$((attempt + 1))" > count
case "$1" in
  recover) if (( attempt == 1 )); then exit 0; fi; echo 'Received status code 429 from server' ;;
  busy) echo 'Received status code 503 from server' ;;
  plugin|missing)
    if [[ $1 == plugin ]] && (( attempt == 1 )); then exit 0; fi
    code=404
    if [[ $1 == plugin ]]; then code=429; fi
    echo "Failed to get resource: HEAD. [HTTP HTTP/1.1 $code: https://example.test/marker.pom]"
    echo "Plugin Repositories (could not resolve plugin artifact 'example:marker:1.0')" ;;
  compile) echo 'Kotlin compilation failed' ;;
esac
exit 42
EOF
printf '#!/usr/bin/env bash\necho "$1" >> waits\n' > sleep
chmod +x build sleep
export PATH="$work:$PATH"
for scenario in recover busy plugin missing compile; do
  echo 0 > count
  : > waits
  status=0
  bash "$root/tools/retry-gradle-download.sh" ./build "$scenario" || status=$?
  case "$scenario" in
    recover|plugin) [[ $status == 0 && $(<count) == 2 && $(<waits) == 45 ]] ;;
    busy) [[ $status == 42 && $(<count) == 3 && $(<waits) == $'45\n90' ]] ;;
    compile|missing) [[ $status == 42 && $(<count) == 1 && ! -s waits ]] ;;
  esac
done
