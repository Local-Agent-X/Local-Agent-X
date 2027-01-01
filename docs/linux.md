# Local Agent X on Linux

What the Linux install puts where, the two sandboxes it depends on, and what
to do when a kernel setting blocks them. No maintainer runs Linux day to day:
the shell cage is tested in CI on Ubuntu, and the installer and the AppImage
were checked by hand in WSL, not on a Linux desktop. If something here does
not match your machine, report it.

## What runs on Linux

| Machine | Server and web UI | Desktop app |
|---|---|---|
| x64 (most PCs) | yes | yes, as an AppImage |
| arm64 | yes | not yet; use the web UI in a browser |

There is no `.deb` or `.rpm` package. The AppImage needs no root and updates
itself in place (see [Updates](#updates)).

The desktop app needs **glibc 2.39 or newer**: Ubuntu 24.04 LTS is the oldest
supported distribution, and others with glibc 2.39 or later (Debian 13,
Fedora 40, Linux Mint 22 and later) meet it too. The AppImage is built on
GitHub's Ubuntu 24.04 image and launch-tested there, because a native module
compiled in the build (the terminal's node-pty) needs the build machine's glibc
or older; ubuntu-22.04 was not chosen because GitHub is retiring that image in
April 2027. Before the AppImage is launched or published, the build reads the
glibc and libstdc++ versions every binary in it needs and fails if any is newer
than Ubuntu 24.04's
([scripts/linux-desktop-smoke/glibc-floor.mjs](../scripts/linux-desktop-smoke/glibc-floor.mjs)).
Ubuntu 22.04, Debian 12 and other distributions with an older glibc
are not tested. The app as built today may run there (its binaries currently
need glibc 2.34), but nothing launch-tests it and an update may need glibc
2.39 at any time: use them at your own discretion. When the terminal's native module is what cannot load, the
app still starts and only the Terminal tab is unavailable, with the reason
(for example ``version `GLIBC_2.42' not found``). The server and web UI have no such floor of their own; they
run wherever the Node.js build the installer downloads does.

## Linux desktop downloads are off until proven

The AppImage is built and launch-tested on every release build, but it is not
published until it is proven to start on stock Ubuntu 23.10 and later, where
AppArmor restricts the user namespaces Chromium's sandbox needs. Until then
`./install.sh` installs the server and the web UI, finds no `latest-linux.yml`
on the update feed, and finishes without the desktop app, listing it as
unavailable; a later `./install.sh` adds it once it is published.

The proof is the rolling release workflow's
**Linux AppImage under Ubuntu's AppArmor restriction** job
(`smoke-linux-apparmor` in
[.github/workflows/installer-rolling.yml](../.github/workflows/installer-rolling.yml),
running [scripts/linux-desktop-smoke/smoke.sh](../scripts/linux-desktop-smoke/smoke.sh)
`installed`). On GitHub's Ubuntu 24.04 runner it checks that
`kernel.apparmor_restrict_unprivileged_userns` reads 1 and leaves it on,
installs the AppImage with the installer's own desktop step, installs the
AppArmor profile with the commands the installer prints, and starts the app
through the menu entry's launcher twice: mounted with FUSE (libfuse 2
installed) and extracted (`APPIMAGE_EXTRACT_AND_RUN=1`). It then starts the
installed AppImage directly with the profile, which tells the launcher apart
from the profile; the build job also starts it through the launcher with the
restriction lifted (`smoke.sh launcher`). Each start must show
a renderer in a user namespace of its own and no process with `--no-sandbox`.
A start that does not get there prints why before it is stopped: its
processes with their AppArmor labels and namespaces, the app's error output
from the launcher's log, the kernel's AppArmor messages and what the app
wrote; a failed run of either job keeps those logs, and any crash dump, as an
artifact.
Before installing the profile it also checks that the AppImage is refused its
sandbox without it, so a pass means the profile is what lets it start. You can
run the same test on an Ubuntu 24.04 machine with
`bash scripts/linux-desktop-smoke/smoke.sh installed <AppImage> <latest-linux.yml>`;
it installs and then removes `/etc/apparmor.d/local-agent-x` with sudo, and
refuses to run where that file already exists.

While publishing is off, a failure of that job is a warning and the run stays
green. To turn Linux downloads on, after the job has passed on a run of `main`,
a maintainer sets the repository variable `LINUX_DESKTOP_PUBLISH` to `true`:

```bash
gh variable set LINUX_DESKTOP_PUBLISH --body true
```

or **Settings → Secrets and variables → Actions → Variables** on GitHub. From
the next release build on, the AppImage and `latest-linux.yml` go on the update
feed and the rolling release, the rolling release is titled for Linux too, and
the job is required: if it fails, nothing Linux is published. Windows and macOS
never wait for the Linux jobs either way. Deleting the variable stops new Linux
publishes; files already on the releases stay.

## Install

From the repository directory:

```bash
./install.sh
```

The script, then the shared installer it hands off to
([scripts/install-common.mjs](../scripts/install-common.mjs)):

1. Downloads the official Node.js build from nodejs.org into
   `~/.lax/runtime`, checked against nodejs.org's SHA-256 list, and puts it
   first on `PATH`. Neither sudo nor a particular distribution is needed. Only
   if that download fails does it fall back to NodeSource's package on
   apt-based systems, which asks for your sudo password; on other systems it
   tells you to install Node 24 and stops.
2. Checks for Python 3 (installed with apt, which asks for sudo, when it is
   missing) and the shell sandbox (bubblewrap, below). The sandbox check
   never runs sudo: when something is missing it prints the command for your
   distribution.
3. Installs the npm dependencies, builds the server and writes
   `~/.lax/config.json` (its `projectRoot` is the repository directory). On
   Linux it skips onnxruntime-node's CUDA download, which fails for the
   pinned version; the CPU runtime is in the package.
4. Downloads the desktop app's update feed (`latest-linux.yml`) and the
   AppImage it names, and refuses the AppImage unless its SHA-512 matches the
   feed's; a mismatch stops the install. If the feed has no Linux AppImage or
   cannot be reached, the install finishes without the desktop app, lists it
   as unavailable at the end, and a later `./install.sh` adds it. A feed whose
   version is older than the installed AppImage is not taken: the installed
   app stays.
5. Checks for libfuse 2 (`libfuse.so.2`), which the AppImage uses to mount
   itself and which Ubuntu 22.04 and later no longer install by default. When
   it is missing the installer prints the command for your distribution (on
   Ubuntu 24.04 and later, `sudo apt install libfuse2t64`; before that,
   `libfuse2`) and never runs it. The app starts without it, only more slowly:
   see [When the desktop app does not start](#when-the-desktop-app-does-not-start).

Set `LAX_SKIP_APP=1` to skip the desktop app on a headless or server-only
machine. The server then runs with `npm start` from the repository directory,
and the UI is at `http://127.0.0.1:7007`.

### Files the desktop app adds

Everything is under your home directory
([scripts/installer/linux-desktop.mjs](../scripts/installer/linux-desktop.mjs)):

| Path | What |
|---|---|
| `~/.local/share/local-agent-x/Local-Agent-X.AppImage` | the app |
| `~/.local/share/local-agent-x/version` | the installed AppImage's version, so a later install never goes back to an older one. The installer writes it when it places the AppImage, and the app when it starts as that AppImage, so after the app has updated itself it names the version it updated to |
| `~/.local/share/local-agent-x/launch` | what the menu entry runs: checks the sandbox can start, then starts the AppImage |
| `~/.local/share/local-agent-x/launch.log` | the app's error output from its last start through the menu entry, which the launcher reads when the app fails to start |
| `~/.local/share/local-agent-x/local-agent-x.apparmor` | an AppArmor profile for the app, for you to install if your kernel needs it |
| `~/.local/share/applications/local-agent-x.desktop` | the menu entry |
| `~/.local/share/icons/local-agent-x.png` | its icon |
| `~/.lax/uninstall/lax-uninstall.sh` | the uninstaller |

Running, the app keeps its browser data in `~/.config/Local Agent X`, and its
updater downloads the next AppImage into `~/.cache/local-agent-x-desktop-updater`
(`$XDG_CACHE_HOME` when set).

## The two sandboxes, and user namespaces

Two sandboxes need the kernel to let an ordinary user create a *user
namespace*:

- **The shell cage.** The agent's shell commands run inside bubblewrap
  (`bwrap`), which keeps them away from your credential folders and sends
  their network through the app's egress proxy. Without it the app runs shell
  commands unconfined, says so in **Settings → Security**, and asks you to
  acknowledge that before any unattended shell use.
- **Chromium's sandbox** in the desktop app. The app never runs without it: it
  is never started with `--no-sandbox`.

Three kernel settings can refuse user namespaces. The installer and
**Settings → Security** name the one that applies:

| Setting | Seen on | Machine-wide fix |
|---|---|---|
| `kernel.apparmor_restrict_unprivileged_userns=1` | Ubuntu 23.10 and later | `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0` |
| `kernel.unprivileged_userns_clone=0` | older Debian, hardened kernels | `sudo sysctl -w kernel.unprivileged_userns_clone=1` |
| `user.max_user_namespaces=0` | hardened kernels | `sudo sysctl -w user.max_user_namespaces=15000` |

A `sysctl -w` lasts until reboot; to keep it, put the same `name=value` line in
a file under `/etc/sysctl.d/`.

### Ubuntu's AppArmor restriction

On Ubuntu 23.10 and later, AppArmor lets a program create user namespaces only
when a profile allows it. The narrower fix is a profile for Local Agent X
alone. The installer writes one beside the app; install it with:

```bash
sudo install -m 644 ~/.local/share/local-agent-x/local-agent-x.apparmor /etc/apparmor.d/local-agent-x
sudo apparmor_parser -r /etc/apparmor.d/local-agent-x
```

The profile attaches to the installed AppImage's real path (with any symlink
in your home directory's path resolved, as AppArmor matches it) and allows it
user namespaces; it is otherwise unconfined, the pattern Chromium's own
documentation gives for apps that bring their own sandbox. The AppImage's
runtime then starts the app from its FUSE mount (`/tmp/.mount_*`) or its
extracted copy (`/tmp/appimage_extracted_*`); no profile attaches to those
paths, and AppArmor keeps a process in an unconfined-mode profile across such
a start, so the allowance reaches Chromium. That is what the
[launch test above](#linux-desktop-downloads-are-off-until-proven) checks,
both ways, on Ubuntu 24.04. Because the
AppImage is a file you own, any program running as you could replace it and
inherit that allowance, which is what every program could do before the
restriction existed. The machine-wide `sysctl` above lifts the restriction for
everything instead.

For the shell cage, Ubuntu's bubblewrap package usually comes with its own
profile, so `bwrap` often works under the restriction; the installer's
sandbox check says whether it does on your machine. The cage uses only a
`bwrap` in a directory you cannot write (a system directory such as
`/usr/bin`), so a program running as you cannot replace it; the installer
checks that same `bwrap`, and reports one only in `~/bin` or
`~/.local/bin` as not installed.

### When the desktop app does not start

- **From the menu:** if the kernel refuses the sandbox, the launcher shows a
  dialog (through zenity, kdialog, xmessage or notify-send, whichever is
  installed) with the fix above, and does not start the app. Chromium would
  otherwise abort before the app could say anything. The AppArmor profile
  counts once it is in `/etc/apparmor.d` and, where your user can read the
  kernel's list of loaded profiles, loaded. When something the launcher
  cannot check refuses the sandbox anyway (a container's seccomp filter,
  another security module, or a profile that did not take effect), Chromium
  aborts on its own; the launcher reads Chromium's message from
  `~/.local/share/local-agent-x/launch.log` and shows a dialog saying the
  sandbox could not start, instead of nothing. It never retries without the
  sandbox.
- **Slow to start, without libfuse 2:** the launcher sees that `libfuse.so.2`
  is missing and starts the AppImage with `APPIMAGE_EXTRACT_AND_RUN=1`, so it
  unpacks itself into a temporary directory on every start instead of
  mounting. Install libfuse 2 (above) to make starts fast again.
- **Started with `--no-sandbox`:** the app shows a dialog saying it will not
  run without its sandbox, then quits. AppImage integration tools
  (AppImageLauncher, Gear Lever) copy the menu entry built into the AppImage,
  and electron-builder puts `--no-sandbox` in that entry when the build leaves
  `executableArgs` empty or unset. Use the menu entry the installer wrote.
- **The AppImage run directly** (from a file manager or a terminal) skips the
  launcher's checks. On a kernel that refuses the sandbox no window appears,
  and Chromium prints why to the terminal. Without libfuse 2 the AppImage
  prints "AppImages require FUSE to run" and exits; from a file manager,
  nothing appears.

## Updates

- **The app's code** (the server, the UI, the desktop shell's own scripts)
  updates the same way on every platform: from the repository the install
  came from.
- **The AppImage** updates itself only when it runs as the installed AppImage
  file: the updater downloads the new AppImage from the same feed, checks its
  SHA-512 against `latest-linux.yml`, and replaces the file. Any other way of
  running the desktop app (an unpacked build, a copy elsewhere) is updated by
  running `./install.sh` again from the Local Agent X folder; Settings says so
  for such an install, and its download link for a desktop app too old for
  the current code opens [Install](#install), not a bare AppImage. The
  installer refuses a feed older than the installed AppImage's version.
- **No publisher signature.** Windows updates are Authenticode-signed and
  macOS updates notarized with the project's Developer ID; a Linux AppImage
  carries no signature at all. The installer and the in-app updater check
  only that its SHA-512 matches `latest-linux.yml`, and both come from the
  same GitHub release over HTTPS. Whoever can publish to the project's
  `desktop-stable` release can therefore ship code to every Linux install;
  on Windows and macOS they would also need the project's signing keys. See
  [SECURITY.md](../SECURITY.md).

## Uninstall

```bash
bash ~/.lax/uninstall/lax-uninstall.sh            # keeps your data in ~/.lax
bash ~/.lax/uninstall/lax-uninstall.sh --delete-data
```

It removes the AppImage, the launcher, the menu entry, the icon, the app's
browser data and the updater's download folder. If you
installed the AppArmor profile, removing it needs sudo, so the uninstaller
prints the commands instead:
`sudo apparmor_parser -R /etc/apparmor.d/local-agent-x && sudo rm /etc/apparmor.d/local-agent-x`.

## Known gaps

The Linux features that are missing or unverified are listed in
[known-issues.md](known-issues.md#linux-desktop-gaps-a-linux-user-will-meet).
