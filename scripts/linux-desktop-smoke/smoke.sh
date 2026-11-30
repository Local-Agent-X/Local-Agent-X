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
#   smoke.sh installed <AppImage> <latest-linux.yml>
#     What a user on stock Ubuntu 24.04 gets. Ubuntu's AppArmor restriction on
#     unprivileged user namespaces must be on, and stays on. The installer's
#     own desktop step installs the AppImage into a fresh home from a local
#     copy of the feed (install-app.mjs), then:
#       1. as a control, the installed AppImage run directly must be refused
#          its sandbox, and the launcher must refuse to start it;
#       2. the AppArmor profile goes in with the commands the installer gives;
#       3. the menu entry's launcher must start the app mounted with FUSE
#          (libfuse 2 must be installed),
#       4. and again with APPIMAGE_EXTRACT_AND_RUN=1, from the extracted copy.
#     It installs the profile as /etc/apparmor.d/local-agent-x with sudo and
#     removes it at the end; it refuses to run where that file already exists.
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
  # Which AppArmor profile each runs under: with the installer's profile, the
  # app should still be in it after the AppImage runtime's exec.
  if [ -d /sys/kernel/security/apparmor ]; then
    for pid in $browser $renderer; do
      say "AppArmor label of $pid: $(proc_read text "/proc/$pid/attr/current" | tr -d '\n')"
    done
  fi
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
  # Both namespaces must be read: one that cannot be read is no evidence.
  if [ -z "$browser" ] || [ -z "$renderer" ] || [ -z "$browser_ns" ] || [ -z "$renderer_ns" ] || [ "$browser_ns" = "$renderer_ns" ]; then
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

PROFILE_TARGET=/etc/apparmor.d/local-agent-x
LOADED_PROFILES=/sys/kernel/security/apparmor/profiles

remove_profile() {
  sudo apparmor_parser -R "$PROFILE_TARGET" 2>/dev/null || true
  sudo rm -f "$PROFILE_TARGET"
}

# Whether the dynamic linker can find libfuse.so.2.
has_libfuse2() {
  local ldconfig
  for ldconfig in ldconfig /sbin/ldconfig /usr/sbin/ldconfig; do
    if command -v "$ldconfig" >/dev/null 2>&1; then
      local libs
      libs=$("$ldconfig" -p 2>/dev/null) || true
      printf '%s\n' "$libs" | grep -q '^[[:space:]]*libfuse\.so\.2[[:space:]]' && return 0
      break
    fi
  done
  return 1
}

# The installed app on a kernel that restricts user namespaces, as a user gets it.
smoke_installed() {
  local appimage metadata here restricted
  appimage=$(realpath "$1")
  metadata=$(realpath "$2")
  here=$(dirname "$(realpath "${BASH_SOURCE[0]}")")
  restricted=$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null || echo absent)
  if [ "$restricted" != 1 ]; then
    error "kernel.apparmor_restrict_unprivileged_userns is $restricted here, not 1. This test is for a kernel that restricts unprivileged user namespaces through AppArmor, as stock Ubuntu 24.04 does, and it never lifts the restriction."
    return 1
  fi
  say "kernel.apparmor_restrict_unprivileged_userns=1: the restriction is on, and stays on."
  if [ -e "$PROFILE_TARGET" ]; then
    error "$PROFILE_TARGET exists: this machine has Local Agent X's AppArmor profile, which this test would replace. Run it elsewhere."
    return 1
  fi
  has_libfuse2 || { error "libfuse 2 is not installed (on Ubuntu 24.04: sudo apt install libfuse2t64); one launch mounts the AppImage with FUSE."; return 1; }
  command -v xvfb-run >/dev/null || { error "xvfb-run is missing (on Ubuntu: sudo apt install xvfb)"; return 1; }

  local home="$WORK/home" commands="$WORK/apparmor-commands.sh"
  rm -rf "$home"
  mkdir -p "$home"
  say "== the installer's desktop step, from a local copy of the feed"
  node "$here/install-app.mjs" "$home" "$appimage" "$metadata" "$commands"
  local installed="$home/.local/share/local-agent-x/Local-Agent-X.AppImage"
  local launcher="$home/.local/share/local-agent-x/launch"

  # The control: without the profile the restriction must bite, or nothing
  # below proves the profile does anything.
  launch "control: the installed AppImage run directly, without the profile" refused '/appimage_extracted_[^/]*/' \
    "$WORK/control.log" env HOME="$home" APPIMAGE_EXTRACT_AND_RUN=1 xvfb-run -a "$installed" || return 1
  say "== control: the launcher, without the profile"
  # No display, so it can only print its reason, never pop a dialog up.
  if env -u DISPLAY -u WAYLAND_DISPLAY -u DBUS_SESSION_BUS_ADDRESS HOME="$home" "$launcher" >"$WORK/launcher-refusal.log" 2>&1; then
    cat "$WORK/launcher-refusal.log"
    error "the launcher started the app although the AppArmor profile is not installed."
    return 1
  fi
  cat "$WORK/launcher-refusal.log"
  if ! grep -Fq "cannot start: this computer restricts the user namespaces its sandbox needs" "$WORK/launcher-refusal.log"; then
    error "the launcher refused, but not for the AppArmor restriction."
    return 1
  fi

  say "== the AppArmor profile, installed with the installer's own commands:"
  cat "$commands"
  trap remove_profile EXIT
  sh -ex "$commands"
  local loaded
  loaded=$(sudo cat "$LOADED_PROFILES") || loaded=''
  if ! printf '%s\n' "$loaded" | grep -q '^local-agent-x '; then
    error "the profile is not in the kernel's list of loaded profiles after apparmor_parser."
    return 1
  fi
  say "loaded: $(sudo cat "$LOADED_PROFILES" | grep '^local-agent-x ')"

  local status=0
  launch "the menu entry's launcher, mounted with FUSE" ready '/\.mount_[^/]*/' "$WORK/fuse.log" \
    env HOME="$home" xvfb-run -a "$launcher" || status=1
  launch "the menu entry's launcher, extracted (APPIMAGE_EXTRACT_AND_RUN=1)" ready '/appimage_extracted_[^/]*/' "$WORK/extracted.log" \
    env HOME="$home" APPIMAGE_EXTRACT_AND_RUN=1 xvfb-run -a "$launcher" || status=1
  if [ "$status" -ne 0 ]; then
    say "If the AppArmor labels above show the app outside the local-agent-x profile, the profile's allowance did not reach it across the AppImage runtime's exec."
  fi
  return "$status"
}

usage="usage: smoke.sh appimage <AppImage> | smoke.sh installed <AppImage> <latest-linux.yml>"
case "${1:-}" in
  appimage)
    [ $# -eq 2 ] || { error "$usage"; exit 2; }
    smoke_appimage "$2"
    ;;
  installed)
    [ $# -eq 3 ] || { error "$usage"; exit 2; }
    smoke_installed "$2" "$3"
    ;;
  *)
    error "$usage"
    exit 2
    ;;
esac
