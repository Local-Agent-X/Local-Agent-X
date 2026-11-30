#!/usr/bin/env bash
# Launch tests for the Linux desktop AppImage, always with Chromium's sandbox
# on. The rolling installer workflow runs them before anything publishes the
# AppImage (.github/workflows/installer-rolling.yml); they run the same on any
# x64 Linux machine that has xvfb-run.
#
#   smoke.sh appimage <AppImage>
#     The AppImage itself, extracted (APPIMAGE_EXTRACT_AND_RUN=1), in a fresh
#     home. Whether the kernel lets it build its sandbox is the caller's
#     business: the workflow lifts Ubuntu's AppArmor restriction first.
#
# A launch passes only when the app logs that it is ready, its desktop updater
# is live (an AppImage updates itself), no process it
# started has --no-sandbox, and a renderer runs in a user namespace of its
# own, apart from the browser process's: Chromium's sandbox at work. Never
# --no-sandbox, here or anywhere. LAX_SMOKE_DIR names the scratch directory
# (default: a new one under /tmp); the logs stay there.
set -euo pipefail

# A fresh home has no config.json, so the app starts its bundled main process.
# Its ready handler starts the desktop updater, whose first line is the ready
# signal; on an AppImage that line is its update check, never "unavailable".
READY='[native-updater] '
# What Chromium prints when it cannot build its sandbox, and refuses to run.
NO_SANDBOX='No usable sandbox|Failed to move to new namespace|SUID sandbox helper|setuid_sandbox_host|without --no-sandbox'
APP_BINARY=local-agent-x-desktop

WORK=${LAX_SMOKE_DIR:-$(mktemp -d /tmp/lax-linux-smoke.XXXXXX)}
mkdir -p "$WORK"

say() { printf '%s\n' "$*"; }
error() { printf '::error::%s\n' "$*"; }

# A /proc file of another process. A sandboxed Chromium process is not
# dumpable, so this user may not read some of its files; root may.
proc_read() {
  local how=$1 path=$2
  if [ "$how" = link ]; then readlink "$path" 2>/dev/null || sudo -n readlink "$path" 2>/dev/null || true
  else tr '\0' ' ' <"$path" 2>/dev/null || sudo -n cat "$path" 2>/dev/null | tr '\0' ' ' || true
  fi
}

# Every process started under $1, however deep.
descendants() {
  local table frontier next pid child found=""
  table=$(ps -e -o pid= -o ppid=)
  frontier=$1
  while [ -n "$frontier" ]; do
    next=""
    for pid in $frontier; do
      for child in $(awk -v parent="$pid" '$2 == parent { print $1 }' <<<"$table"); do
        found="$found $child"
        next="$next $child"
      done
    done
    frontier=$next
  done
  printf '%s\n' "$found"
}

# Stop what a launch started: the app first, so it can quit (and a FUSE mount
# can come down), then whatever is left.
stop_launch() {
  local runner=$1 browser=$2 pids
  pids=$(descendants "$runner")
  if [ -n "$browser" ]; then kill -TERM "$browser" 2>/dev/null || true; fi
  for _ in $(seq 1 10); do
    kill -0 "$runner" 2>/dev/null || break
    sleep 1
  done
  # shellcheck disable=SC2086 # a list of pids
  kill -TERM $pids "$runner" 2>/dev/null || true
  sleep 2
  # shellcheck disable=SC2086
  kill -KILL $(descendants "$runner") $pids "$runner" 2>/dev/null || true
  wait "$runner" 2>/dev/null || true
}

# launch NAME EXPECT DIRECTORY LOG COMMAND...
# Runs COMMAND in the background and waits for the app.
#   EXPECT=ready    the app must log ready, sandboxed, running from a directory
#                   matching DIRECTORY (a regex; the FUSE mount or the
#                   extracted copy).
#   EXPECT=refused  Chromium must refuse to start for want of its sandbox.
# Returns non-zero, after saying why, when it does not.
launch() {
  local name=$1 expect=$2 directory=$3 log=$4
  shift 4
  say "== $name"
  "$@" >"$log" 2>&1 &
  local runner=$! verdict=timeout
  for _ in $(seq 1 120); do
    if grep -Eq "$NO_SANDBOX" "$log"; then verdict=sandbox; break; fi
    if grep -Fq -- "$READY" "$log"; then verdict=ready; break; fi
    if ! kill -0 "$runner" 2>/dev/null; then verdict=exited; break; fi
    sleep 1
  done
  if grep -Eq "$NO_SANDBOX" "$log"; then verdict=sandbox; fi

  # The browser process and a renderer. A sandboxed renderer lives in its own
  # user namespace, apart from the browser's.
  local browser="" renderer="" unsandboxed="" pid args
  for _ in $(seq 1 30); do
    browser=""; renderer=""; unsandboxed=""
    for pid in $(descendants "$runner"); do
      args=$(proc_read text "/proc/$pid/cmdline")
      case " $args " in *" --no-sandbox "*) unsandboxed="$unsandboxed $pid" ;; esac
      [[ "$args" =~ ${directory}${APP_BINARY}( |$) ]] || continue
      case "$args" in
        *--type=renderer*) renderer=$pid ;;
        *--type=*) ;;
        *) browser=$pid ;;
      esac
    done
    if [ -n "$renderer" ] || [ "$verdict" != ready ]; then break; fi
    sleep 1
  done
  local browser_ns="" renderer_ns=""
  if [ -n "$browser" ]; then browser_ns=$(proc_read link "/proc/$browser/ns/user"); fi
  if [ -n "$renderer" ]; then renderer_ns=$(proc_read link "/proc/$renderer/ns/user"); fi
  say "browser ${browser:-none} (user ns ${browser_ns:-?}), renderer ${renderer:-none} (user ns ${renderer_ns:-?})"
  stop_launch "$runner" "$browser"
  # Extract-and-run lists every file it unpacks; the log is the rest.
  grep -Ev '^/[^ ]*/appimage_extracted_[^ ]*$' "$log" || true

  if [ "$expect" = refused ]; then
    if [ "$verdict" = sandbox ]; then say "As expected, Chromium refused to start without its sandbox."; return 0; fi
    error "$name: Chromium was expected to refuse to start for want of its sandbox, but it did not ($verdict)."
    return 1
  fi
  case "$verdict" in
    sandbox) error "$name: Chromium's sandbox could not start, so the AppImage refused to run. Unprivileged user namespaces are blocked; the app is never started with --no-sandbox."; return 1 ;;
    timeout|exited) error "$name: the AppImage never logged that it was ready ($verdict)."; return 1 ;;
  esac
  if grep -Fq "[native-updater] unavailable" "$log"; then
    error "$name: the AppImage's desktop updater reported itself unavailable; an AppImage updates itself."
    return 1
  fi
  if [ -n "$unsandboxed" ]; then error "$name: an app process ran with --no-sandbox:$unsandboxed"; return 1; fi
  if [ -z "$browser" ] || [ -z "$renderer" ] || [ -z "$browser_ns" ] || [ "$browser_ns" = "$renderer_ns" ]; then
    error "$name: no renderer ran inside Chromium's user-namespace sandbox (browser ${browser:-none} in ${browser_ns:-?}, renderer ${renderer:-none} in ${renderer_ns:-?}), or none ran from $directory."
    return 1
  fi
  say "$name: the app started, logged ready, and its renderer ran in Chromium's sandbox."
}

# The AppImage on its own, extracted, in a fresh home.
smoke_appimage() {
  local appimage
  appimage=$(realpath "$1")
  command -v xvfb-run >/dev/null || { error "xvfb-run is missing (on Ubuntu: sudo apt install xvfb)"; return 1; }
  chmod +x "$appimage"
  mkdir -p "$WORK/home"
  # TMPDIR: the extracted copy goes under the scratch directory, where only
  # this launch's processes run from.
  launch "the AppImage, extracted" ready "^$WORK/appimage_extracted_[^/]*/" "$WORK/launch.log" \
    env HOME="$WORK/home" TMPDIR="$WORK" APPIMAGE_EXTRACT_AND_RUN=1 xvfb-run -a "$appimage"
}

case "${1:-}" in
  appimage)
    [ $# -eq 2 ] || { error "usage: smoke.sh appimage <AppImage>"; exit 2; }
    smoke_appimage "$2"
    ;;
  *)
    error "usage: smoke.sh appimage <AppImage>"
    exit 2
    ;;
esac
