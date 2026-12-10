# Sourced by noninteractive Bash only in the release job. Capture expanded build
# arguments in a separate file (including nested bridge builds on Apple/Android).
case "$0" in
  *tools/build-*.sh|*tools/patch-mpv-moltenvk.sh|*tools/release/desktop-codecs.sh|*tools/release/build-app.sh)
    exec 9>>"$MM_RELEASE_EVIDENCE/commands-$(basename "$0")-$$.log"
    if (( BASH_VERSINFO[0] >= 4 )); then BASH_XTRACEFD=9; else exec 2> >(tee -a "$MM_RELEASE_EVIDENCE/commands-$(basename "$0")-$$.log" >&2); fi
    set -x
    ;;
esac
