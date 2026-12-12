# Enable tracing only in the selected native scripts. Shell startup hooks are
# not reliable across the runner shells and must not trace unrelated tools.
if [[ -z ${MM_REBUILD_FROM:-} ]]; then
  trace_file="$MM_RELEASE_EVIDENCE/commands-$(basename "$0")-$$.log"
  if (( BASH_VERSINFO[0] > 4 || (BASH_VERSINFO[0] == 4 && BASH_VERSINFO[1] >= 1) )); then
    exec 9>>"$trace_file"
    BASH_XTRACEFD=9
  else
    exec 2> >(tee -a "$trace_file" >&2)
  fi
  set -x
fi
