# Local Agent X

A self-hosted personal agent platform. It runs on your machine, and the server binds to `127.0.0.1` only. LAX-owned provider credentials and secrets are encrypted at rest; chat sessions, memory, uploads, and audit logs are stored locally by default but are not all encrypted by LAX, so use full-disk encryption for that boundary. Agent Sync can mirror configured memory, sessions, sanitized configuration/sidebar state, and workspace data to a user-configured Git remote; use a private repository. Prompts and attached context go to the selected LLM provider; browser, web, email, connector, MCP, sync, and other external tools can send data to their configured services when invoked. A local Ollama model keeps model inference on-device, but it does not disable those separately configured outbound capabilities.

Shell tools default to the **guarded** cage. On macOS and Linux it is a kernel cage: credential paths are denied while normal development network access remains available. On Windows it is a sandbox account behind a firewall fence, which the installer provisions with one administrator prompt (Settings can install it later). Where the cage is not installed or not proven, the effective mode falls back visibly to `host`; unattended shell use then requires an explicit host acknowledgement. Settings exposes guarded, unconfined host, and network-isolated Docker choices. The stricter network-denying `seatbelt`/`bwrap` profiles are selected through `LAX_SANDBOX` or config. See [docs/tool-call-security.md](docs/tool-call-security.md) for the in-process policy layer and [SECURITY.md](SECURITY.md) for deployment guidance.

Beyond chat, it ships voice (push-to-talk and full-duplex), scheduled missions on cron, a tool-executor with a default-deny policy, and a workspace where the agent builds and serves its own small apps. The runtime UI is a single HTTP server you open in any browser. Customization routes through connector manifests in the data directory (an external API becomes `/api/connectors/<name>/...` without touching core code), workspace apps, and settings. An app the agent builds can carry its own assistant by talking to your agents, but only after you approve that app: its conversations run with your full powers, so read [what you are allowing](docs/app-chat-security.md) first. Two Agent X machines on the same network can talk: once you pair them, or approve an app on this computer, a caller can ask this machine's agent for one chat turn with your chat's powers (never to change Agent X itself, schedule work or start a build), and an approved app receives replies outside Agent X's protections; serving is off until you turn it on, so read [what serving opens](docs/mcp-serving.md) first. The agent's file tools refuse writes to its own install outside the workspace in every mode, and the shell cage does the same where it is installed (in the unconfined `host` fallback only the protected engine files are guarded): changes to its `config/` directory (its system prompt and rules, which hot-reload) and to its source go through a `self_edit` tool that is off by default and unlocked by the user-owned `developer_mode` setting, which also unlocks autopilot. Platform updates are validated before they land: every update is built, booted, and smoke-tested in an isolated sandbox before it can replace the running install.

It's research-grade software, not a polished product. Active development — see [Status](#status) for the current refactor.

## System requirements

- **OS**: Windows 10/11, macOS (Apple Silicon or Intel), Linux (x64 for the desktop app; arm64 runs the server and web UI). See [docs/linux.md](docs/linux.md).
- **RAM**: 8 GB minimum, 16 GB recommended (Ollama + Chromium + the runtime are each non-trivial).
- **Network**: ~2.5–3.5 GB of one-time downloads during install (Node, Ollama, the embedding model, npm packages, plus Visual Studio Build Tools on Windows).

The install scripts fetch everything below if it's missing — you don't have to install Node or Ollama yourself. The totals are what to expect end-to-end.

| What gets installed | Windows | macOS |
|---|---|---|
| Local Agent X source (extracted) | 280 MB | 280 MB |
| Node.js 22 LTS | ~150 MB | ~150 MB |
| Python 3.12 | ~100 MB | (usually preinstalled) |
| Ollama runtime | ~600 MB | ~500 MB |
| Ollama embedding model (`mxbai-embed-large`) | 670 MB | 670 MB |
| C++ toolchain: Visual Studio Build Tools (Win) / Xcode Command Line Tools (Mac) | ~3 GB | ~1 GB |
| `npm install` deps (Playwright Chromium + sherpa-onnx dominate) | ~1.2 GB | ~1.2 GB |
| Electron desktop build + `desktop/node_modules` | — | ~750 MB |
| `Local Agent X.app` in `/Applications` | — | ~250 MB |
| **Total installed footprint** | **~6 GB** | **~4.5 GB** (or ~3.5 GB if Xcode CLT is already present) |

**Free at least 8 GB** before running the installer. npm extraction and Ollama's content-addressed model pull both need transient scratch space well above their final on-disk size.

**The C++ toolchain is required, not optional** on both platforms — it's how native npm modules (`better-sqlite3`, `sherpa-onnx`, `sqlite-vec`, `@napi-rs/canvas`) compile from source when a prebuilt binary doesn't match your exact Node ABI. The installer bootstraps it for you: on Windows it pulls Visual Studio Build Tools via winget; on macOS, if `xcode-select -p` returns nothing it triggers `xcode-select --install` (a system dialog appears) and exits — you click **Install**, accept the license, then re-run the installer. Bundling the toolchain up-front avoids a half-finished install when a single dep fails to compile.

## Install

Clone or download the repository first, then run the installer for your OS from inside the repo directory:

| OS | How to run |
|---|---|
| macOS | Double-click `install.command` in Finder (or run `./install.sh` from Terminal) |
| Windows | Double-click `install.bat` (or run `.\install.ps1` in PowerShell) |
| Linux | `./install.sh` from a terminal |

> **First-time macOS users:** if you downloaded the repo as a ZIP, the first double-click may be blocked with "cannot be opened because it is from an unidentified developer." Right-click `install.command` → **Open** → **Open** to clear it; subsequent runs go through normally. (`.sh` files are not double-clickable on Mac — they open in a text editor instead of running. The `.command` extension is the macOS convention that tells Finder "run this in Terminal." You do not need Xcode.)

Each script is a thin wrapper that bootstraps Node + Ollama (if missing) and then runs the shared core at [scripts/install-common.mjs](scripts/install-common.mjs); `install.command` itself just hands off to `install.sh` so there's one source of truth.

**What you end up with on macOS:** a real `Local Agent X.app` in `/Applications`, Spotlight- and Launchpad-launchable. Clicking the red X **hides** the window — the server stays alive in the **menu bar** (top-right, next to the clock) so scheduled missions and background jobs keep running. To actually stop the server, use the menu-bar icon's **Quit** item. Headless mode (`npm run dev`) still works for development and is what install.command uses to seed `dist/` for the packaged app. Set `LAX_SKIP_APP=1` to skip the .app build during install if you only want the headless server.

**What you end up with on Linux:** the desktop app as an AppImage in `~/.local/share/local-agent-x/`, downloaded from the release feed and checked against its SHA-512, with a **Local Agent X** entry in your applications menu. The usual path needs no sudo: Node comes from nodejs.org into `~/.lax/runtime`, and when the shell sandbox needs bubblewrap, the AppImage wants libfuse 2 (missing on stock Ubuntu 22.04 and later), or Ubuntu's AppArmor setting blocks the sandboxes, the installer prints the command to run instead of running it. If the release feed has no Linux AppImage, the install finishes without the desktop app and says so; that is the case until the AppImage passes its launch test on stock Ubuntu 24.04 and the maintainers turn Linux downloads on ([docs/linux.md](docs/linux.md#linux-desktop-downloads-are-off-until-proven)), so for now Linux gets the server and the web UI. It asks for sudo only to fall back to NodeSource's Node when the nodejs.org download fails, or to install Python 3 with apt when it is missing. The app never starts with its sandbox turned off; [docs/linux.md](docs/linux.md) covers the sandboxes, the AppArmor profile, updates and uninstalling. Set `LAX_SKIP_APP=1` for a headless server.

**First-time install on macOS is slow (~3–5 min, ~500 MB)** because it builds the Electron bundle and produces the .app. Subsequent runs are fast (electron-builder caches its downloads).

## Quick start

1. Run `install.command` (double-click in Finder) — wait for "Install complete."
2. Open **Launchpad**, click **Local Agent X**. (First launch only: right-click → **Open** → **Open** to clear macOS Gatekeeper, since the build isn't code-signed.)
3. Sign in a provider. Open **Settings → Model Provider**:
   - **Anthropic** — sign in through the Claude CLI flow or paste a `claude setup-token`.
   - **OpenAI or xAI** — use the built-in OAuth flow, or save an API key in the encrypted secrets vault.
   - **Other cloud providers** — save an API key in the encrypted secrets vault. **Ollama** needs no cloud credential.
4. Talk to the agent. The chat box is the main entry point; voice and scheduled missions live under their own panels on the sidebar. See [docs/agent-capabilities.md](docs/agent-capabilities.md) for the things you can ask it to do (e.g. "change the app to dark mode", "build me a todo app", "dream now").

**Languages:** chat in any language your model speaks. The interface and spoken replies are in English, and some checks read English best. [docs/languages.md](docs/languages.md) says what works in which language.

Embedding defaults are seeded into `~/.lax/settings.json` on first install (Ollama + `mxbai-embed-large`). Provider and chat model are not pre-seeded — you pick them on first run via Settings → Model Provider. Edit `~/.lax/settings.json` directly to change defaults, or change them from the UI.

Provider OAuth/setup-token storage and CLI sign-ins have different encryption boundaries. See [docs/provider-auth.md](docs/provider-auth.md) before backing up, moving, or manually deleting credential files.

## Dev commands

| Script | Use |
|---|---|
| `npm run dev` | Run the server in dev mode (tsx, no build step). |
| `npm run dev:watch` | Same, with auto-restart on `src/` changes. |
| `npm run dev:supervised` | Run under the supervisor (auto-restart on crash). |
| `npm run build` | Build to `dist/` for production. |
| `npm start` | Run the built artifact. |
| `npm test` | Run the in-repo test suite. |
| `npm run test:unit` | Run the vitest unit suite. |
| `npm run test:fixtures` | Run prompt-fixture replay tests. |
| `npx tsc --noEmit` | Typecheck without emitting. |
| `npm run docs:generated` | Regenerate [docs/agent-capabilities.md](docs/agent-capabilities.md) from the main-chat audience map (`src/tools/audience-map.ts`). CI pre-flight fails if it's stale. |
| `npm run docs:map` | Regenerate [docs/codebase-map.md](docs/codebase-map.md) (structural map of `src/`). `npm run build` fails if it's stale. |

There is no separate lint step.

## Architecture overview

**Reading the code?** [ARCHITECTURE.md](ARCHITECTURE.md) is the current code map — every major subsystem to its canonical file, with superseded/dead directories flagged so you don't trace into them. Start there; its companion [docs/codebase-map.md](docs/codebase-map.md) is auto-generated (live importer counts, size tiers, god files, and the genuinely-dead dirs) and the build keeps it fresh. Historical design and migration records under `docs/` are labeled as such and defer to these runtime owners.

Three lanes for change: **runtime state** flips through the agent's `setting` tool or an HTTP endpoint (settings, provider, theme — never edit files for live state), **self-modification** of the agent's own `config/` directory (which hot-reloads) or source goes through `self_edit` in developer mode, since the file tools and the shell cage refuse writes there, and **external sites** flow through the `browser` tool rather than raw fetch. Every tool call runs through the `src/tool-execution/` pipeline and the in-process run rules; new tools need an explicit allow rule in the matching per-domain policy fragment (`src/tool-policy/tool-policies.<domain>.ts`). The architectural rules are non-negotiable and live in [AGENTS.md](AGENTS.md) — read that before touching the codebase.

## Status

Active development.

Security contact: see [SECURITY.md](SECURITY.md).

## License

Local Agent X is **source-available** under the Apache License 2.0 with the
[Commons Clause](https://commonsclause.com/) condition. See [LICENSE](LICENSE).

In plain terms:

- **Free, forever, for anyone** — use it, modify it, self-host it, read all the
  source. Companies may run it internally for their own operations at no cost.
- **You may not sell it.** No paid product, no commercial hosted/SaaS offering,
  and no charging others for it or for support/hosting whose value comes from
  the software.
- There is no change date — these terms do not convert to a more permissive
  license over time.

Licensor: P MAJ LABS LLC. This summary is for convenience only; the [LICENSE](LICENSE)
file is the binding text.

## Contributing

Pull requests are welcome. Contributors sign the [Contributor License Agreement](CLA.md)
once, on their first pull request; [CONTRIBUTING.md](CONTRIBUTING.md) explains how.

## Credits

Local Agent X is built on a lot of open-source work — Whisper, Kokoro,
Chatterbox, PyTorch, Playwright, Electron, and many more. See
[docs/CREDITS.md](docs/CREDITS.md) for the full acknowledgments.

It also ships official agent skills from Supabase, Stripe, Firebase, Cloudflare,
Neon, Google Cloud, AWS and Vercel, unmodified and under their own licenses — see
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
