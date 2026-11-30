// GENERATED from src/desktop-contract/linux-install.ts by scripts/check-desktop-contract.mjs --sync. Do not edit.
// The Linux desktop install, as the server and the desktop app both describe
// it to the user. Both name the same way to bring an install up to date that
// the app cannot update itself, so the Settings text and the download link
// the server offers never disagree.

/** What updates a Linux install the AppImage's own updater cannot: the
 *  installer, run again from the repository the install came from. */
export const LINUX_REINSTALL_COMMAND = "./install.sh";

/** Where docs/linux.md walks through that install, the page a Linux desktop
 *  app too old for the current code is sent to. */
export const LINUX_INSTALL_DOCS_URL = "https://github.com/Local-Agent-X/Local-Agent-X/blob/main/docs/linux.md#install";
