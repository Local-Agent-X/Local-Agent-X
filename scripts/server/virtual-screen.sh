#!/usr/bin/env bash
# The screen of a server that has none: an X display kept in memory, for the
# agent's browser to open on and a paired phone's Live Screen to show. Run by the
# agentx-screen service (install-server.sh), which sets DISPLAY and XAUTHORITY.
#
# Whoever reaches this display can watch and drive the browser, so it answers
# only to programs holding the key in XAUTHORITY. That file is under ~/.lax, which
# the sandbox hides from the agent's shell commands.
set -euo pipefail
: "${DISPLAY:?}" "${XAUTHORITY:?}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

umask 077
rm -f "$XAUTHORITY"
touch "$XAUTHORITY"
xauth -q -f "$XAUTHORITY" add "$DISPLAY" . "$(mcookie)"

# What is seen while no browser is open.
(
  for _ in $(seq 1 50); do xrandr >/dev/null 2>&1 && break; sleep 0.2; done
  xsetroot -cursor_name left_ptr
  hsetroot -center "$HERE/screen-idle.png"
  # Every window fills the screen; without it each new chat's browser opens a
  # little further down and right, until it hangs off the edge.
  exec matchbox-window-manager -use_titlebar no
) &

# The agent's 1280x800 page and the browser's bars above it. -noreset keeps the picture above when
# the last program leaves.
exec Xvfb "$DISPLAY" -screen 0 1280x888x24 -auth "$XAUTHORITY" -nolisten tcp -noreset
