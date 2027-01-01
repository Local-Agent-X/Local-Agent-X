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
#   smoke.sh launcher <AppImage> <latest-linux.yml>
#     The installer's desktop step installs the AppImage into a fresh home
#     from a local copy of the feed (install-app.mjs), and the menu entry's
#     launcher must start it, on a kernel that lets Chromium build its sandbox
#     without the AppArmor profile (the caller's business, as for appimage).
#     The launcher and the installed home, apart from AppArmor.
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
#       4. and again with APPIMAGE_EXTRACT_AND_RUN=1, from the extracted copy;
#       5. the installed AppImage run directly, extracted, must start too: the
#          profile attaches to it by path either way, so this tells the
#          launcher apart from the profile.
#     It installs the profile as /etc/apparmor.d/local-agent-x with sudo and
#     removes it at the end; it refuses to run where that file already exists.
#
# A launch passes only when the app logs that it is ready, its desktop updater
# is live (an AppImage updates itself), no process it
# started has --no-sandbox, and a renderer runs in a user namespace of its
# own, apart from the browser process's: Chromium's sandbox at work. Never
# --no-sandbox, here or anywhere. A launch that does not go as expected says
# why before it is stopped: its processes with their AppArmor labels and
# namespaces, the browser's signal masks and kernel stack, the kernel's
# AppArmor and user-namespace messages, the app's environment, its error
# output and the files it wrote. LAX_SMOKE_DIR names the scratch directory
# (default: a new one under /tmp); the logs stay there, and so does a copy of
# any crash dump, in crash-dumps/.
# LAX_SMOKE_READY_SECONDS (default 120) is how long a launch may take to be
# ready; shorten it only to see that report, never in the workflow.
set -euo pipefail

# A fresh home has no config.json, so the app starts its bundled main process.
# Its ready handler starts the desktop updater, whose first line is the ready
# signal; on an AppImage that line is its update check, never "unavailable".
READY='[native-updater] '
# What Chromium prints when it cannot build its sandbox, and refuses to run.
NO_SANDBOX='No usable sandbox|Failed to move to new namespace|SUID sandbox helper|setuid_sandbox_host|without --no-sandbox'
# What the kernel logs when AppArmor or the user-namespace restriction refuses
# something, or a process crashes.
KERNEL_DENIALS='apparmor="(DENIED|AUDIT)"|userns|segfault'
# Extract-and-run lists every file it unpacks, one path per line.
EXTRACTION_LINE='^/[^ ]*/appimage_extracted_[^ ]*$'
APP_BINARY=local-agent-x-desktop
READY_SECONDS=${LAX_SMOKE_READY_SECONDS:-120}
# A launch not ready by then has its processes listed once while it waits, so
# one that comes and goes is seen too.
EARLY_SNAPSHOT_SECONDS=15

WORK=${LAX_SMOKE_DIR:-$(mktemp -d /tmp/lax-linux-smoke.XXXXXX)}
mkdir -p "$WORK"
HERE=$(dirname "$(realpath "${BASH_SOURCE[0]}")")
# Every launch gets a fresh home here.
APP_HOME="$WORK/home"
# Where the app's error output goes when it is not in the launch's own log:
# the launcher's log, for a launch through the launcher; empty otherwise.
APP_STDERR=""
# Chromium's own logging goes to the app's error output on every launch.
export ELECTRON_ENABLE_LOGGING=1

say() { printf '%s\n' "$*"; }
error() { printf '::error::%s\n' "$*"; }

case "$READY_SECONDS" in
  '' | *[!0-9]*) error "LAX_SMOKE_READY_SECONDS must be a number of seconds, not '$READY_SECONDS'"; exit 2 ;;
esac

# Nanoseconds cut to milliseconds here: not every date honours %3N.
now_ms() { printf '%d\n' $(($(date +%s%N) / 1000000)); }
seconds_since() {
  local ms=$(($(now_ms) - $1))
  printf '%d.%02d' $((ms / 1000)) $((ms % 1000 / 10))
}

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
      # shellcheck disable=SC2013 # one pid per word
      for child in $(awk -v parent="$pid" '$2 == parent { print $1 }' <<<"$table"); do
        found="$found $child"
        next="$next $child"
      done
    done
    frontier=$next
  done
  printf '%s\n' "$found"
}

# Whether Chromium said it cannot build its sandbox: in the launch's own log,
# or in the launcher's log of the app's error output.
refused_sandbox() {
  grep -Eq "$NO_SANDBOX" "$1" 2>/dev/null && return 0
  [ -n "$APP_STDERR" ] && grep -Eq "$NO_SANDBOX" "$APP_STDERR" 2>/dev/null
}

# Every process a launch started, $1 included: where it is, what it waits on,
# its AppArmor label and namespaces, and its command line.
process_table() {
  local pid row label
  say "pid ppid stat elapsed threads wchan | AppArmor label | user ns | pid ns | command line"
  for pid in "$1" $(descendants "$1"); do
    row=$(ps -o pid=,ppid=,stat=,etime=,nlwp=,wchan:24= -p "$pid" 2>/dev/null) || continue
    label=-
    if [ -d /sys/kernel/security/apparmor ]; then label=$(proc_read text "/proc/$pid/attr/current" | tr -d '\n'); fi
    say "$row | $label | $(proc_read link "/proc/$pid/ns/user") | $(proc_read link "/proc/$pid/ns/pid") | $(proc_read text "/proc/$pid/cmdline" | cut -c1-300)"
  done
}

# The browser process: its state, the signals it blocks and handles, and its
# kernel stack. SigCgt bit 0x4000 is SIGTERM: a handler there means the app
# got as far as installing its own.
browser_report() {
  local browser=$1 status caught
  status=$(cat "/proc/$browser/status" 2>/dev/null || sudo -n cat "/proc/$browser/status" 2>/dev/null) || status=""
  printf '%s\n' "$status" | grep -E '^(State|Threads|SigBlk|SigIgn|SigCgt):' || say "(its status is gone)"
  caught=$(printf '%s\n' "$status" | awk '$1 == "SigCgt:" { print $2 }')
  if [ -n "$caught" ]; then
    if (((16#$caught & 0x4000) != 0)); then say "SIGTERM: a handler is installed"
    else say "SIGTERM: no handler installed"; fi
  fi
  say "kernel stack of $browser:"
  sudo -n cat "/proc/$browser/stack" 2>/dev/null || say "(not readable without root)"
}

# What the kernel logged since $1 (seconds since the epoch) about AppArmor,
# user namespaces or a crash.
kernel_messages() {
  local since=$1 messages
  if messages=$(sudo -n journalctl -k -q --no-pager --since "@$since" 2>/dev/null); then :
  elif messages=$(sudo -n dmesg 2>/dev/null); then say "(no kernel journal: the whole kernel ring buffer)"
  else say "(the kernel log is not readable here)"; return 0
  fi
  local matched
  matched=$(printf '%s\n' "$messages" | grep -E "$KERNEL_DENIALS" || true)
  if [ -n "$matched" ]; then printf '%s\n' "$matched" | tail -n 200; else say "(none)"; fi
}

# The environment the app started with ($1, the browser), or else this
# script's, cut to what decides where it writes and what it talks to.
app_environment() {
  local environment=""
  if [ -n "$1" ]; then
    environment=$(tr '\0' '\n' 2>/dev/null <"/proc/$1/environ" || sudo -n cat "/proc/$1/environ" 2>/dev/null | tr '\0' '\n') || environment=""
  fi
  if [ -z "$environment" ]; then say "(the browser's is not readable; this script's)"; environment=$(env); fi
  printf '%s\n' "$environment" | grep -E '^(XDG_|DBUS_|TMPDIR=|DISPLAY=|WAYLAND_DISPLAY=|HOME=|APPIMAGE|APPDIR=|ELECTRON_)' | sort || true
}

# Why a launch did not go as expected, while its processes still run.
# explain_launch RUNNER BROWSER STARTED-AT UNSANDBOXED
explain_launch() {
  local runner=$1 browser=$2 since=$3 unsandboxed=$4
  say "-- the processes this launch started"
  process_table "$runner"
  if [ -n "$browser" ]; then
    say "-- the browser process $browser"
    browser_report "$browser"
  fi
  say "-- unsandboxed processes:${unsandboxed:- none}"
  say "-- the kernel's AppArmor, user-namespace and crash messages since the launch began"
  kernel_messages "$since"
  say "-- the app's environment"
  app_environment "$browser"
}

# Files the app wrote, since the launch began ($1, a file made then), where
# it keeps its settings and data, and any crash dump in its home.
new_files() {
  local stamp=$1 dir found=""
  for dir in "$APP_HOME/.config" "${XDG_CONFIG_HOME:-}" "$APP_HOME/.lax"; do
    if [ -z "$dir" ] || [ ! -d "$dir" ]; then continue; fi
    # head may close the pipe on find, or find meet a file it may not read.
    found+=$(find "$dir" -type f -newer "$stamp" 2>/dev/null | head -n 100 || true)$'\n'
  done
  found+=$(find "$APP_HOME" -name '*.dmp' 2>/dev/null | head -n 100 || true)
  printf '%s\n' "$found" | sort -u | grep . || say "(none)"
}

# Copy every crash dump written since the launch began ($1, a file made then)
# into $WORK/crash-dumps, which the workflow uploads when a launch fails. The
# app writes them under XDG_CONFIG_HOME where that is set, as it is on GitHub's
# runners: outside $WORK, so they were lost with the machine.
keep_crash_dumps() {
  local stamp=$1 dir dump
  for dir in "$APP_HOME" "${XDG_CONFIG_HOME:-}"; do
    if [ -z "$dir" ] || [ ! -d "$dir" ]; then continue; fi
    while IFS= read -r dump; do
      mkdir -p "$WORK/crash-dumps"
      if cp "$dump" "$WORK/crash-dumps/"; then say "kept $WORK/crash-dumps/$(basename "$dump")"; fi
    done < <(find "$dir" -type f -name '*.dmp' -newer "$stamp" 2>/dev/null)
  done
}

# Stop what a launch started: the app first, so it can quit (and a FUSE mount
# can come down), then whatever is left. Says how long the app took to exit.
stop_launch() {
  local runner=$1 browser=$2 pids signalled
  pids=$(descendants "$runner")
  signalled=$(now_ms)
  if [ -n "$browser" ]; then kill -TERM "$browser" 2>/dev/null || true; fi
  for _ in $(seq 1 50); do
    kill -0 "$runner" 2>/dev/null || break
    sleep 0.2
  done
  if [ -n "$browser" ]; then
    if kill -0 "$runner" 2>/dev/null; then say "after SIGTERM to the browser ($browser), the launch was still running $(seconds_since "$signalled") s later; stopping the rest"
    else say "after SIGTERM to the browser ($browser), the launch had exited within $(seconds_since "$signalled") s"; fi
  fi
  # shellcheck disable=SC2086 # a list of pids
  kill -TERM $pids "$runner" 2>/dev/null || true
  sleep 2
  # shellcheck disable=SC2086,SC2046 # lists of pids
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
  local started="${log%.log}.started" launched
  # The launcher makes its log afresh; one left from a launch before is no
  # evidence about this one.
  if [ -n "$APP_STDERR" ]; then rm -f "$APP_STDERR"; fi
  : >"$started"
  launched=$(date +%s)
  "$@" >"$log" 2>&1 &
  local runner=$! verdict=timeout waited
  for waited in $(seq 1 "$READY_SECONDS"); do
    if refused_sandbox "$log"; then verdict=sandbox; break; fi
    if grep -Fq -- "$READY" "$log"; then verdict=ready; break; fi
    if ! kill -0 "$runner" 2>/dev/null; then verdict=exited; break; fi
    if [ "$waited" -eq "$EARLY_SNAPSHOT_SECONDS" ]; then
      say "-- not ready after ${waited} s; its processes so far:"
      process_table "$runner"
    fi
    sleep 1
  done
  if refused_sandbox "$log"; then verdict=sandbox; fi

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
  local as_expected=no
  if [ "$expect" = refused ]; then
    if [ "$verdict" = sandbox ]; then as_expected=yes; fi
  # Every later pass criterion, so a launch that is ready but fails one of
  # them still prints why.
  elif [ "$verdict" = ready ] && [ -n "$renderer" ] && [ -z "$unsandboxed" ] \
    && [ -n "$browser_ns" ] && [ -n "$renderer_ns" ] && [ "$browser_ns" != "$renderer_ns" ] \
    && ! grep -Fq "[native-updater] unavailable" "$log"; then as_expected=yes
  fi
  if [ "$as_expected" != yes ]; then explain_launch "$runner" "$browser" "$launched" "$unsandboxed"; fi
  stop_launch "$runner" "$browser"
  grep -Ev "$EXTRACTION_LINE" "$log" || true
  # The launcher empties its log on the next start, so it is kept beside this
  # launch's own.
  local stderr_copy=""
  if [ -n "$APP_STDERR" ]; then
    stderr_copy="${log%.log}.stderr.log"
    cp "$APP_STDERR" "$stderr_copy" 2>/dev/null || : >"$stderr_copy"
  fi
  if [ "$as_expected" != yes ]; then
    if [ -n "$stderr_copy" ]; then
      say "-- the app's error output, from the launcher's log $APP_STDERR (kept as $stderr_copy), last 200 lines:"
      { grep -Ev "$EXTRACTION_LINE" "$stderr_copy" || true; } | tail -n 200
    fi
    say "-- files the app wrote in its home's settings and data directories since the launch began:"
    new_files "$started"
    keep_crash_dumps "$started"
  fi

  if [ "$expect" = refused ]; then
    if [ "$verdict" = sandbox ]; then say "As expected, Chromium refused to start without its sandbox."; return 0; fi
    error "$name: Chromium was expected to refuse to start for want of its sandbox, but it did not ($verdict)."
    return 1
  fi
  case "$verdict" in
    sandbox) error "$name: Chromium's sandbox could not start, so the AppImage refused to run. Unprivileged user namespaces are blocked; the app is never started with --no-sandbox."; return 1 ;;
    timeout|exited) error "$name: the AppImage never logged that it was ready ($verdict, after ${READY_SECONDS} s at most); app processes with --no-sandbox:${unsandboxed:- none}."; return 1 ;;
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

# The installer's own desktop step into a fresh home, from a local copy of the
# feed. install-app.mjs reports where it put things; installed_path reads them.
install_app() {
  local appimage=$1 metadata=$2 commands=$3
  rm -rf "$APP_HOME"
  mkdir -p "$APP_HOME"
  say "== the installer's desktop step, from a local copy of the feed"
  node "$HERE/install-app.mjs" "$APP_HOME" "$appimage" "$metadata" "$commands" "$WORK/installed-paths"
}

# A path of the installed app (appImage, launcher or launchLog), as the
# installer's own module names it (linuxDesktopPaths, via install-app.mjs).
installed_path() {
  local path
  path=$(sed -n "s/^$1=//p" "$WORK/installed-paths")
  [ -n "$path" ] || { error "install-app.mjs reported no $1 path" >&2; return 1; }
  printf '%s\n' "$path"
}

# The installed app through the menu entry's launcher, with no AppArmor
# restriction to get past.
smoke_launcher() {
  local appimage metadata launcher
  appimage=$(realpath "$1")
  metadata=$(realpath "$2")
  command -v xvfb-run >/dev/null || { error "xvfb-run is missing (on Ubuntu: sudo apt install xvfb)"; return 1; }
  install_app "$appimage" "$metadata" "$WORK/apparmor-commands.sh"
  launcher=$(installed_path launcher)
  # Without libfuse 2 the launcher has the AppImage extract itself.
  APP_STDERR=$(installed_path launchLog)
  launch "the menu entry's launcher, with no restriction on user namespaces" ready '/(\.mount_|appimage_extracted_)[^/]*/' "$WORK/launcher.log" \
    env HOME="$APP_HOME" xvfb-run -a "$launcher"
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
  local appimage metadata restricted
  appimage=$(realpath "$1")
  metadata=$(realpath "$2")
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

  local home=$APP_HOME commands="$WORK/apparmor-commands.sh" installed launcher
  install_app "$appimage" "$metadata" "$commands"
  installed=$(installed_path appImage)
  launcher=$(installed_path launcher)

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
  # Through the launcher, the app's error output goes to the launcher's log.
  APP_STDERR=$(installed_path launchLog)
  launch "the menu entry's launcher, mounted with FUSE" ready '/\.mount_[^/]*/' "$WORK/fuse.log" \
    env HOME="$home" xvfb-run -a "$launcher" || status=1
  launch "the menu entry's launcher, extracted (APPIMAGE_EXTRACT_AND_RUN=1)" ready '/appimage_extracted_[^/]*/' "$WORK/extracted.log" \
    env HOME="$home" APPIMAGE_EXTRACT_AND_RUN=1 xvfb-run -a "$launcher" || status=1
  APP_STDERR=""
  launch "the installed AppImage run directly, with the profile" ready '/appimage_extracted_[^/]*/' "$WORK/direct.log" \
    env HOME="$home" APPIMAGE_EXTRACT_AND_RUN=1 xvfb-run -a "$installed" || status=1
  if [ "$status" -ne 0 ]; then
    say "If the AppArmor labels above show the app outside the local-agent-x profile, the profile's allowance did not reach it across the AppImage runtime's exec."
  fi
  return "$status"
}

usage="usage: smoke.sh appimage <AppImage> | smoke.sh launcher <AppImage> <latest-linux.yml> | smoke.sh installed <AppImage> <latest-linux.yml>"
case "${1:-}" in
  appimage)
    [ $# -eq 2 ] || { error "$usage"; exit 2; }
    smoke_appimage "$2"
    ;;
  launcher)
    [ $# -eq 3 ] || { error "$usage"; exit 2; }
    smoke_launcher "$2" "$3"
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
