#!/usr/bin/env bash
# Local Agent X — macOS/Linux CLI installer (thin wrapper).
# GUI installer is the preferred path on macOS (see the .app bundle at the
# repo root). This wrapper exists for CLI users + the GUI's child-process
# invocation, which ultimately resolves to `node scripts/install-common.mjs
# --ipc`.
#
# Bootstrap is minimal: ensure Node 22+ is present (chicken-and-egg, since
# install-common.mjs needs Node to run), then hand off. All other install
# steps (Xcode CLT, Python, bubblewrap check, Ollama, npm install, model pull,
# build, desktop app) now live in scripts/install-common.mjs so a single
# source of truth covers both CLI and GUI flows.
set -euo pipefail
cd "$(dirname "$0")"

# Keep in sync with installer NodeBootstrap.cs NODE_FALLBACK_VERSION and
# desktop/src/node-runtime.ts MANAGED_NODE_VERSION.
NODE_VER="24.16.0"
OS="$(uname -s)"

# Provision the app-owned official Node into ~/.lax/runtime and put it first on
# PATH; the desktop app's server spawn puts the same directory first
# (desktop/src/server-process.ts). macOS: brew's node is ad-hoc signed, so its
# TCC grants die on every `brew upgrade` (see desktop/src/node-runtime.ts); the
# official build is Developer-ID signed. Linux: the official build needs no
# sudo and no particular distro, where NodeSource needed both. Checked against
# nodejs.org's SHASUMS256.txt. The package manager is the fallback only if this
# download fails.
provision_managed_node() {
  local rt="$HOME/.lax/runtime" platform arch sum_tool pkg tmp expected actual
  case "$OS" in
    Darwin) platform=darwin; sum_tool="shasum -a 256" ;;
    Linux) platform=linux; sum_tool="sha256sum" ;;
    *) return 0 ;;
  esac
  case "$(uname -m)" in
    arm64|aarch64) arch=arm64 ;;
    x86_64|amd64) arch=x64 ;;
    *) echo "[install] no official Node build for $(uname -m); using the system's"; return 0 ;;
  esac
  if [[ -x "$rt/bin/node" ]] && [[ "$(cat "$rt/.node-version" 2>/dev/null)" == "$NODE_VER" ]]; then return 0; fi
  pkg="node-v${NODE_VER}-${platform}-${arch}"
  echo "[install] Provisioning Node ${NODE_VER} (${pkg}) into ${rt}…"
  tmp="$(mktemp -d)"
  if curl -fsSL "https://nodejs.org/dist/v${NODE_VER}/${pkg}.tar.gz" -o "$tmp/${pkg}.tar.gz" \
    && curl -fsSL "https://nodejs.org/dist/v${NODE_VER}/SHASUMS256.txt" -o "$tmp/SHASUMS256.txt"; then
    expected="$(awk -v f="${pkg}.tar.gz" '$2 == f { print $1 }' "$tmp/SHASUMS256.txt")"
    actual="$($sum_tool "$tmp/${pkg}.tar.gz" | awk '{ print $1 }')"
    if [[ -n "$expected" && "$expected" == "$actual" ]]; then
      # --no-same-owner: under sudo, tar would keep the archive's owner (uid
      # 1001), and whoever has that uid could replace the node root then runs.
      { rm -rf "$rt" && mkdir -p "$rt" \
        && tar -xzf "$tmp/${pkg}.tar.gz" -C "$rt" --strip-components=1 --no-same-owner \
        && echo "$NODE_VER" > "$rt/.node-version"; } || echo "[install] managed Node provision failed — falling back"
    else
      echo "[install] ${pkg}.tar.gz does not match nodejs.org's SHA-256; not using it — falling back"
    fi
  else
    echo "[install] could not download ${pkg} from nodejs.org — falling back"
  fi
  rm -rf "$tmp"
}

provision_managed_node
if [[ -x "$HOME/.lax/runtime/bin/node" ]]; then export PATH="$HOME/.lax/runtime/bin:$PATH"; fi

# Fallback bootstrap: if no usable node is on PATH yet (the managed download
# failed, or an architecture nodejs.org does not build), install one so
# install-common.mjs can run.
if ! command -v node >/dev/null 2>&1 || [[ "$(node -v | sed 's/v//;s/\..*//')" -lt 22 ]]; then
  echo "[install] Installing Node 24 (LTS)…"
  if [[ "$OS" == "Darwin" ]]; then
    command -v brew >/dev/null 2>&1 || /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"
    brew install node@24 && brew link --overwrite --force node@24
  elif command -v apt-get >/dev/null 2>&1; then
    echo "[install] Falling back to NodeSource's Node 24 package; this asks for your sudo password."
    curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
    sudo apt-get install -y nodejs
  else
    echo "[install] Node 22 or newer is required. Install Node 24 from https://nodejs.org or your distribution's package manager, then run this again." >&2
    exit 1
  fi
fi

exec node scripts/install-common.mjs "$@"
