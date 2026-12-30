# Known issues — code-level bugs

Code defects (not doc bugs) surfaced by the docs-sync audit. Each is verified
against source. Remove an entry when its fix lands.

> Tracked here rather than as GitHub issues so the record ships with the code;
> the follow-up tracker on GitHub holds the externally visible ones.

Six of the original seven were fixed on 2026-06-04 (stale comments in
self-edit-sandbox / a since-removed policy engine / catalog / resampler; its dangling
`LICENSE.md` metadata; sovits torch pin — which turned out to be a real
cu126/2.5.1 wheel mismatch, now unified to 2.6.0; and `LAX_FORCE_CPU_TORCH` is
now honored by the sovits installers). The items below remain.

## Lite voice sidecar is GPU-only; the CI "cpu" voice artifacts are mislabeled or CPU-unverified

- **Where:** [python/voice/requirements.txt](../python/voice/requirements.txt),
  [python/chatterbox/install.ps1:73](../python/chatterbox/install.ps1#L73),
  [.github/workflows/build-voice-artifacts.yml:103](../.github/workflows/build-voice-artifacts.yml#L103)
  (`build-lite`, `build-chatterbox`)
- **What:** The lite sidecar is GPU-only by design — `voice/requirements.txt`
  hard-pins `onnxruntime-gpu==1.20.1` + `nvidia-cublas-cu12` / `nvidia-cudnn-cu12`
  ("voice **GPU** sidecar … all assume CUDA 12.x"). chatterbox installs
  `chatterbox-streaming --extra-index-url …/cu128` but *does* honor
  `LAX_FORCE_CPU_TORCH` (`chatterbox/install.ps1:73`) — under it the installer
  keeps chatterbox's pinned CPU torch and skips the CUDA override, so the
  chatterbox `-cpu-` artifact is at least torch-CPU (full CPU operation is
  still unverified). The **lite** installer has no CPU code path:
  `voice/requirements.txt` hard-pins `onnxruntime-gpu` and the `nvidia-*` CUDA
  wheels regardless of `LAX_FORCE_CPU_TORCH`. The CI jobs run on GPU-less
  `windows-latest` and upload `lite-venv-cpu-py311.zip` /
  `chatterbox-venv-cpu-py311.zip` — but the lite venv contains CUDA-only
  packages. On a CPU-only end-user box `onnxruntime-gpu` finds no CUDA
  providers (the lite installer's own verify step even prints CUDA
  troubleshooting). So the lite "cpu" artifact can't run TTS on a CUDA-less
  box.
- **Why not fixed here:** CPU-ifying a GPU sidecar (swap `onnxruntime-gpu` →
  `onnxruntime`, drop the `nvidia-*` wheels, use the CPU torch index) is a
  dependency-graph change that must be validated by actually building and
  running the venv on a CPU box — it can't be verified by inspection, and a
  wrong change risks breaking the working GPU path while still not producing a
  functioning CPU venv.
- **Fix (needs maintainer decision + CI verification):** either build genuine
  CPU variants of the lite/chatterbox sidecars, or stop building/labeling the
  lite artifact as `-cpu-` (the lite installer still ignores
  `LAX_FORCE_CPU_TORCH`).
- **Type:** build/CI structural gap · **Severity:** medium

## WebRTC voice transport is implemented but unverified on physical hardware

- **Where:** [src/voice/audio-ws.ts](../src/voice/audio-ws.ts),
  [src/voice/voice-peer.ts](../src/voice/voice-peer.ts),
  [src/voice/opus-codec.ts](../src/voice/opus-codec.ts) (and the
  `WebRtcVoiceClient` in the agentxos-mobile repo); see
  [ADR 0002](adr/0002-webrtc-voice-transport-via-werift.md).
- **What:** The WebRTC voice path (werift peer + `@evan/opus` WASM codec,
  signaled over `/ws/voice` via `rtc_offer`/`rtc_answer`/`rtc_ice`, desktop as
  offerer) is fully implemented and default-on behind the phone's transport
  flag, but it has NOT been validated on a physical device: ICE connectivity
  over the broker voice bridge (`channel=voice`, broker-minted STUN/TURN — the
  tailnet transport was removed in `1a681e5e`, so the broker is the only
  phone↔desktop path), real `getUserMedia` AEC quality, and `react-native-webrtc`
  native media all need an EAS rebuild + a phone to confirm. The legacy raw-PCM
  voice path remains the verified default fallback (selected when `hello`
  omits `transport` or sets `"pcm"`), and its removal is deferred until this
  on-device verification passes.
- **Type:** unverified-on-hardware · **Severity:** medium

## Popup-mode Google sign-in renders blank in the in-app browser, and the popup's failure is never logged

- **Where:** [desktop/src/browser-view-popups.ts](../desktop/src/browser-view-popups.ts),
  [desktop/src/browser-partition.ts:346](../desktop/src/browser-partition.ts#L346)
  (`viewWebPreferences`),
  [desktop/src/embedded-chrome-identity.ts:29](../desktop/src/embedded-chrome-identity.ts#L29)
  (`identityOverrideEnabled = false`)
- **What:** Observed 2026-09-22 on LinkedIn → "Continue with Google". The popup
  window opens, titled "Sign In - Google Accounts", and paints nothing but
  white. Sign-in does not visibly complete. The user then chose LinkedIn's
  "Sign in with email" instead, at which point a Google account badge appeared
  in-page and signed them in via Google.
- **Cause is NOT isolated.** Two readings fit the evidence and this entry
  deliberately does not pick one:
  1. *Google refuses the embedded browser.* `identityOverrideEnabled` is false
     by design (a 2026-07-30 bisect found Chrome impersonation is refused by
     Cloudflare while the native UA passes), and the UA normalization strips
     only the app token — the `Electron/…` token survives. Google blocks
     sign-in from embedded browsers. Under this reading the in-page badge came
     from a Google session already present in the partition: the browser
     history shows `accounts.google.com/v3/signin/accountchooser` →
     `dash.cloudflare.com/login/google` on 2026-07-31 in `lax-profile-v2`.
  2. *The popup authenticated but never painted.* The popup's webPreferences
     are unremarkable — no preload, `contextIsolation`, `sandbox`,
     same partition — so nothing local obviously blanks it, and the account
     badge appearing immediately afterwards is consistent with the popup
     having established state.
- **Decisive test (not yet run):** sign out of Google inside the
  `lax-profile-v2` partition, then retry "Continue with Google". If sign-in
  still completes behind a blank popup, it is a paint defect and fixable here;
  if it does not, it is Google's embedded-browser policy and the workaround
  below is the only answer.
- **Second, independent defect — FIXED 2026-09-22:** the episode produced no
  log line at all, so nobody could tell reading 1 from reading 2 after the
  fact. Adopted popups now trace their whole lifetime to `desktop-stdio.log`
  ([browser-view-popups.ts](../desktop/src/browser-view-popups.ts)): opened,
  each main-frame navigation, finished load, a real load failure, a dead or
  unresponsive renderer, closed, and a cap denial. The SUCCESS path is logged
  deliberately — `did-fail-load` alone stays silent for this bug, because the
  load does not fail; a "finished load" line beside a white window is what
  isolates it to paint or page content, and its absence isolates it to the
  network. Only origins are written, never URLs, since an OAuth URL carries a
  live credential. **The next occurrence should therefore be diagnosable from
  the log alone** — re-read it before re-running the decisive test above.
- **Workaround:** use the site's own email/password sign-in where it exists
  ("Sign in with email" on LinkedIn). Do not re-enable the Chrome identity
  override to chase this — that path is already known to break Cloudflare.
- **Type:** unverified-cause + observability gap · **Severity:** medium

## Linux desktop: gaps a Linux user will meet

The Linux desktop app ships as an x64 AppImage ([linux.md](linux.md)). No
maintainer runs it on a Linux desktop; the installer was run end to end in
WSL, and a released AppImage's runtime was started there with and without
libfuse 2. These gaps are known:

- **No native speech helper.** [desktop/src/native-speech.ts](../desktop/src/native-speech.ts)
  has a helper for macOS and Windows only; on Linux the voice tier that needs
  it shows the renderer's "doesn't work in Electron" message.
- **Phone screen sharing has no Linux capture input.**
  [src/screen-stream/ffmpeg-capture.ts](../src/screen-stream/ffmpeg-capture.ts)
  captures with gdigrab (Windows) and avfoundation (macOS); there is no
  x11grab or PipeWire input.
- **Start at login does nothing on Linux.** [desktop/src/autostart.ts](../desktop/src/autostart.ts)
  uses Electron's `app.setLoginItemSettings`, which Electron implements on
  macOS and Windows only; no `~/.config/autostart` entry is written.
- **The tray icon needs an AppIndicator host.** Stock GNOME shows none
  without the AppIndicator extension; closing the window then leaves no
  visible way back to the running app except the menu entry.
- **No computer control on Linux.** [src/tools/input-driver.ts](../src/tools/input-driver.ts)
  refuses every platform but macOS and Windows ("Computer control is only
  supported on macOS and Windows"); X11 and Wayland are both unbuilt.
- **Without libfuse 2 the AppImage starts slowly, or not at all outside the
  menu.** The AppImage runtime electron-builder uses mounts the app with
  libfuse 2 (`libfuse.so.2`), which stock Ubuntu 22.04 and later do not
  install (they ship fuse3). The installer prints the command that installs
  it (`sudo apt install libfuse2t64` on Ubuntu 24.04+, `libfuse2` before),
  and the menu entry's launcher starts the AppImage with
  `APPIMAGE_EXTRACT_AND_RUN=1`, which unpacks it on every start. Run directly,
  the AppImage prints "AppImages require FUSE to run" and exits. A static
  AppImage runtime, which needs no libfuse, would remove this.
- **An AppImage's built-in menu entry can add `--no-sandbox`.** electron-builder
  writes `Exec=AppRun --no-sandbox %U` into the AppImage's own `.desktop`
  file when `executableArgs` is empty or unset; a non-empty list replaces the
  flag. AppImage integration tools copy that entry; the
  app refuses to start that way and says why
  ([desktop/src/linux-sandbox-check.ts](../desktop/src/linux-sandbox-check.ts)),
  so the entry the installer writes is the one that works.
- **Running the AppImage directly on a restricted kernel shows nothing.**
  On Ubuntu 23.10+ without the AppArmor profile, Chromium aborts before the
  app's code runs; only the installer's launcher can explain it. Started from
  a file manager, the app just does not appear.
- **Linux desktop downloads are off until the AppArmor profile is proven.**
  The profile follows the one Chromium documents and the one other AppImage
  apps install, but WSL's kernel has no AppArmor restriction to test it
  against. The rolling release workflow's `smoke-linux-apparmor` job tests it
  on GitHub's Ubuntu 24.04 runner with the restriction on, mounted with FUSE
  and extracted; until that job passes and a maintainer sets
  `LINUX_DESKTOP_PUBLISH`, no AppImage is published and `./install.sh`
  installs the server and the web UI only
  ([linux.md](linux.md#linux-desktop-downloads-are-off-until-proven)).
- **Linux updates have no publisher signature.** The AppImage is checked
  only against the SHA-512 in `latest-linux.yml`, from the same GitHub
  release over HTTPS; see [linux.md](linux.md#updates).
- **arm64 has no desktop app,** and there is no `.deb`/`.rpm`.
- **Type:** platform gaps · **Severity:** medium
