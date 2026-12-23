#!/usr/bin/env bash
# Puts Local Agent X on a rented Linux server and makes it reachable from a
# browser, behind HTTPS and a name and password. What it sets up, and why, is
# docs/hosting.md. Run it as root on a fresh Ubuntu 24.04 (or Debian 13):
#
#   bash install-server.sh                              an address made from the server's IP
#   bash install-server.sh --address agent.example.com  your own name, already pointing here
#   bash install-server.sh --login apple --login google who can sign in (default: owner)
#
# Download and run it again to update: it keeps the data, the address and the
# passwords.
set -euo pipefail

REPO="${AGENTX_REPO:-https://github.com/Local-Agent-X/Local-Agent-X.git}"
REF="${AGENTX_REF:-main}"
# "internal" makes Caddy sign its own certificates: for a machine the internet
# cannot reach. Browsers will warn.
TLS="${AGENTX_TLS:-public}"
ACCOUNT=agentx
HOME_DIR=/home/$ACCOUNT
APP=$HOME_DIR/local-agent-x
DOOR_PORT=7090
UI_PORT="${AGENTX_PORT:-7007}"
SCREEN=:77
SCREEN_KEY=$HOME_DIR/.lax/screen.key
ADDRESS=""
LOGINS=()

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }
fail() { printf '\nStopped: %s\n' "$*" >&2; exit 1; }
as_agent() { runuser -u "$ACCOUNT" -- env -C "${AGENT_CWD:-$HOME_DIR}" HOME="$HOME_DIR" USER="$ACCOUNT" LAX_SKIP_APP=1 LAX_DISABLE_OS_KEYCHAIN=1 PATH="$HOME_DIR/.lax/runtime/bin:/usr/local/bin:/usr/bin:/bin" "$@"; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --address) ADDRESS="${2:-}"; shift 2 || fail "--address needs a name" ;;
    --login) LOGINS+=("${2:-}"); shift 2 || fail "--login needs a name" ;;
    *) fail "I don't know the option $1" ;;
  esac
done

[[ $EUID -eq 0 ]] || fail "run this as root (sudo bash install-server.sh)"
command -v apt-get >/dev/null || fail "this needs Ubuntu or Debian"
[[ -d /run/systemd/system ]] || fail "this needs systemd"
ADDRESS="${ADDRESS#https://}"; ADDRESS="${ADDRESS%/}"; ADDRESS="${ADDRESS,,}"
[[ -z "$ADDRESS" || "$ADDRESS" =~ ^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$ ]] || fail "\"$ADDRESS\" is not a web address"
(( $(df --output=avail -k / | tail -1) > 9000000 )) || fail "this needs about 9 GB of free disk"

say "1/7  System packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -q
apt-get install -y -q ca-certificates curl git gnupg python3 python3-venv bubblewrap build-essential unzip \
  xvfb xauth x11-xserver-utils hsetroot matchbox-window-manager
if ! command -v caddy >/dev/null; then
  # Caddy's own packages, as caddyserver.com/docs/install gives them.
  curl -fsSL https://dl.cloudsmith.io/public/caddy/stable/gpg.key | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -fsSL https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt -o /etc/apt/sources.list.d/caddy-stable.list
  chmod o+r /usr/share/keyrings/caddy-stable-archive-keyring.gpg /etc/apt/sources.list.d/caddy-stable.list
  apt-get update -q
  apt-get install -y -q caddy
fi

# The build takes up to 4 GB, and during an update Agent X, its browser and its
# voices keep running beside it: on an 8 GB server the kernel killed the build.
if (( $(awk '/^(MemTotal|SwapTotal):/ {kb += $2} END {print kb}' /proc/meminfo) < 10000000 )) && ! grep -q '^/swapfile-agentx ' /proc/swaps; then
  say "     Adding 4 GB of swap, so the build has enough memory"
  if [[ ! -e /swapfile-agentx ]]; then
    fallocate -l 4G /swapfile-agentx && chmod 600 /swapfile-agentx && mkswap /swapfile-agentx >/dev/null
  fi
  swapon /swapfile-agentx
  grep -q '^/swapfile-agentx ' /etc/fstab || echo '/swapfile-agentx none swap sw 0 0' >> /etc/fstab
fi

say "2/7  An account of its own for Agent X"
id "$ACCOUNT" >/dev/null 2>&1 || useradd --create-home --shell /bin/bash "$ACCOUNT"
chmod 750 "$HOME_DIR"

say "3/7  Agent X's code"
if [[ -d "$APP/.git" ]]; then
  as_agent git -C "$APP" fetch -q origin "$REF"
  as_agent git -C "$APP" merge --ff-only FETCH_HEAD || fail "the code in $APP was changed on this server, so it can't be updated by itself"
else
  as_agent git clone -q --branch "$REF" "$REPO" "$APP"
fi

say "4/7  Installing and building (about 5 to 15 minutes on a small server)"
AGENT_CWD=$APP as_agent ./install.sh
[[ -f "$APP/dist/web-door/manage.js" ]] || fail "the build did not finish"

say "5/7  The browser the agent uses"
( cd "$APP" && PATH="$HOME_DIR/.lax/runtime/bin:$PATH" node node_modules/playwright-core/cli.js install-deps chromium )
# Playwright says which files it needs and where they go; they are fetched and
# unpacked here, because its own unpacker hangs on the Node this app uses (seen
# on 24.16: it stops after the download, for good).
AGENT_CWD=$APP as_agent node node_modules/playwright-core/cli.js install --dry-run chromium |
  sed -n -e 's/^ *Install location: *//p' -e 's/^ *Download url: *//p' | while read -r place && read -r url; do
  [[ -f "$place/INSTALLATION_COMPLETE" ]] && continue
  [[ "$place" == "$HOME_DIR/.cache/ms-playwright/"* && "$url" == https://* ]] || fail "Playwright named an unexpected browser download"
  zip="$(as_agent mktemp)"
  as_agent curl -fsSL --retry 3 -o "$zip" "$url"
  as_agent mkdir -p "$place"
  as_agent unzip -q -o "$zip" -d "$place"
  as_agent touch "$place/INSTALLATION_COMPLETE"
  rm -f "$zip"
done

say "6/7  The web address"
DOOR() { AGENT_CWD=$APP as_agent node dist/web-door/manage.js "$@"; }
if [[ -z "$ADDRESS" ]]; then
  ADDRESS="$(DOOR list 2>/dev/null | sed -n 's#^https://\([^:]*\):.*#\1#p' || true)"
fi
if [[ -z "$ADDRESS" ]]; then
  IP="$(curl -4fsS --max-time 15 https://api.ipify.org || true)"
  [[ "$IP" =~ ^[0-9.]+$ ]] || fail "I couldn't find this server's public IP; give a name with --address"
  # sslip.io answers any name that holds an IP address with that address.
  ADDRESS="agentx.${IP//./-}.sslip.io"
fi
DOOR address "https://$ADDRESS"

if [[ "$TLS" == internal ]]; then MAIN_TLS="tls internal"; APPS_TLS=$'tls internal {\n\t\ton_demand\n\t}'; else MAIN_TLS=""; APPS_TLS=$'tls {\n\t\ton_demand\n\t}'; fi
CADDYFILE=/etc/caddy/Caddyfile
if [[ -f $CADDYFILE ]] && ! grep -q 'Written by install-server.sh' $CADDYFILE && [[ ! -e $CADDYFILE.before-agentx ]]; then cp $CADDYFILE $CADDYFILE.before-agentx; fi
cat > $CADDYFILE <<CADDY
# Written by install-server.sh (docs/hosting.md); running it again replaces this file.
{
	admin off
	on_demand_tls {
		ask http://127.0.0.1:$DOOR_PORT/door/certificate
	}
}
(agentx) {
	encode zstd gzip
	reverse_proxy 127.0.0.1:$DOOR_PORT {
		flush_interval -1
	}
}
$ADDRESS {
	$MAIN_TLS
	import agentx
}
# Each app the agent builds has an address of its own below the main one.
*.$ADDRESS {
	$APPS_TLS
	import agentx
}
CADDY
caddy validate --config $CADDYFILE --adapter caddyfile >/dev/null 2>&1 || fail "the web server's settings are not valid (caddy validate --config $CADDYFILE)"

# The screen the agent's browser opens on, which a phone's Live Screen shows.
cat > /etc/systemd/system/agentx-screen.service <<UNIT
# Written by install-server.sh (docs/hosting.md).
[Unit]
Description=The screen Local Agent X's browser opens on

[Service]
User=$ACCOUNT
Environment=DISPLAY=$SCREEN
Environment=XAUTHORITY=$SCREEN_KEY
ExecStart=/bin/bash $APP/scripts/server/virtual-screen.sh
Restart=always
RestartSec=2

[Install]
WantedBy=multi-user.target
UNIT
cat > /etc/systemd/system/agentx.service <<UNIT
# Written by install-server.sh (docs/hosting.md).
[Unit]
Description=Local Agent X
After=network-online.target agentx-screen.service
Wants=network-online.target agentx-screen.service

[Service]
User=$ACCOUNT
WorkingDirectory=$APP
Environment=HOME=$HOME_DIR
Environment=PATH=$HOME_DIR/.lax/runtime/bin:/usr/local/bin:/usr/bin:/bin
Environment=LAX_PORT=$UI_PORT
Environment=LAX_DISABLE_OS_KEYCHAIN=1
Environment=DISPLAY=$SCREEN
Environment=XAUTHORITY=$SCREEN_KEY
ExecStart=$HOME_DIR/.lax/runtime/bin/node --max-old-space-size=4096 dist/index.js
Restart=always
RestartSec=5
# Agent X closes its own browser and helpers; only what is left after that is killed.
KillMode=mixed
TimeoutStopSec=30

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable -q agentx-screen agentx caddy
if command -v ufw >/dev/null && ufw status | grep -q '^Status: active'; then ufw allow 80,443/tcp >/dev/null; fi

say "7/7  Starting"
systemctl restart agentx-screen
for _ in $(seq 1 30); do as_agent env DISPLAY="$SCREEN" XAUTHORITY="$SCREEN_KEY" xrandr >/dev/null 2>&1 && break; sleep 0.5; done
as_agent env DISPLAY="$SCREEN" XAUTHORITY="$SCREEN_KEY" xrandr >/dev/null 2>&1 || fail "the screen for the agent's browser did not start. Its log: journalctl -u agentx-screen -n 50"
systemctl restart agentx
for _ in $(seq 1 90); do curl -fsS -o /dev/null "http://127.0.0.1:$UI_PORT/api/health" 2>/dev/null && break; sleep 2; done
curl -fsS -o /dev/null "http://127.0.0.1:$UI_PORT/api/health" || fail "Agent X did not start. Its log: journalctl -u agentx -n 100"
systemctl restart caddy

KNOWN="$(DOOR list | sed 's/^https:[^:]*: *//')"
if [[ ${#LOGINS[@]} -eq 0 && "$KNOWN" == "nobody can sign in yet" ]]; then LOGINS=(owner); fi
say "Agent X is running at https://$ADDRESS"
for login in "${LOGINS[@]}"; do
  if [[ ", $KNOWN," == *", ${login,,},"* ]]; then echo "  $login already has a password (new one: see docs/hosting.md)"; else DOOR add "$login"; fi
done
[[ ${#LOGINS[@]} -eq 0 ]] || printf '\nKeep any password shown above somewhere safe: it is not shown again.\n'
