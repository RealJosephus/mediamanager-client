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
  compile) echo 'Kotlin compilation failed' ;;
esac
exit 42
EOF
printf '#!/usr/bin/env bash\necho "$1" >> waits\n' > sleep
chmod +x build sleep
export PATH="$work:$PATH"
for scenario in recover busy compile; do
  echo 0 > count
  : > waits
  status=0
  bash "$root/tools/retry-gradle-download.sh" ./build "$scenario" || status=$?
  case "$scenario" in
    recover) [[ $status == 0 && $(<count) == 2 && $(<waits) == 45 ]] ;;
    busy) [[ $status == 42 && $(<count) == 3 && $(<waits) == $'45\n90' ]] ;;
    compile) [[ $status == 42 && $(<count) == 1 && ! -s waits ]] ;;
  esac
done
