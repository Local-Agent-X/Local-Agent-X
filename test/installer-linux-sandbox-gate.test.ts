import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  apparmorProfile, CHROMIUM_SANDBOX_FAILURE, sandboxLauncherScript, unexplainedSandboxReason,
} from "../scripts/installer/linux-sandbox-gate.mjs";
import { libfuse2LauncherLines } from "../scripts/installer/linux-appimage-fuse.mjs";
import { linuxDesktopPaths } from "../scripts/installer/linux-desktop.mjs";
import {
  APPARMOR_PROFILE_TARGET, apparmorProfileCommands, apparmorProfileLoaded,
} from "../scripts/installer/linux-install.mjs";
import { INSTALLER_COPIES } from "../scripts/check-installer-copies.mjs";
import { COPY_DIR, SOURCE_DIR } from "../scripts/check-desktop-contract.mjs";

const APP = "/home/ada/.local/share/local-agent-x/Local-Agent-X.AppImage";
const PROFILE = "/home/ada/.local/share/local-agent-x/local-agent-x.apparmor";
const LOG = "/home/ada/.local/share/local-agent-x/launch.log";

describe("AppArmor profile for the AppImage", () => {
  it("attaches to the installed AppImage and allows it user namespaces, nothing else", () => {
    const profile = apparmorProfile(APP)!;
    expect(profile).toContain(`profile local-agent-x "${APP}" flags=(unconfined) {\n  userns,\n`);
    expect(profile).toContain("abi <abi/4.0>,");
    expect(profile).toContain("include if exists <local/local-agent-x>");
  });

  it.each(["/home/a*b/x.AppImage", "/home/a?b/x", "/home/[x]/y", "/home/{a,b}/y", '/home/a"b/y', "/home/a\\b/y", "/home/a\nb/y"])(
    "writes no profile for %j, a path AppArmor would read as a pattern",
    (path) => { expect(apparmorProfile(path)).toBeNull(); },
  );
});

describe("the launcher the menu entry runs", () => {
  const script = sandboxLauncherScript({ appImage: APP, profileSource: PROFILE, log: LOG });
  const start = `'${APP}' "$@" 2>'${LOG}'\n`;

  it("checks every user-namespace restriction before it starts the AppImage, and passes the arguments on", () => {
    expect(script.startsWith("#!/bin/sh\n")).toBe(true);
    expect(script).toMatch(/if blocked '\/proc\/sys\/kernel\/apparmor_restrict_unprivileged_userns' '1' && ! profile_loaded; then/);
    expect(script).toContain("profile_loaded() {\n  [ -e /etc/apparmor.d/local-agent-x ] || return 1\n");
    expect(script).toContain("  printf '%s\\n' \"$profiles\" | grep -q '^local-agent-x '\n");
    expect(script).toMatch(/elif blocked '\/proc\/sys\/kernel\/unprivileged_userns_clone' '0'; then/);
    expect(script).toMatch(/elif blocked '\/proc\/sys\/user\/max_user_namespaces' '0'; then/);
    expect(script).toContain(start);
    expect(script.trimEnd().endsWith('exit "$status"')).toBe(true);
  });

  it("makes the error log readable by its user only, before the app writes to it", () => {
    const privateLog = `(umask 077 && rm -f '${LOG}' && : >'${LOG}')\n`;
    expect(script).toContain(privateLog);
    expect(script.indexOf(privateLog)).toBeLessThan(script.indexOf(start));
    expect(script).not.toMatch(/^umask /m);
  });

  it("never starts the app without its sandbox, and starts it in one place only, after every check", () => {
    expect(script).not.toContain("--no-sandbox");
    const refused = script.indexOf("  tell \"$reason\"\n  exit 1\nfi\n");
    expect(refused).toBeGreaterThan(0);
    expect(script.indexOf(start)).toBeGreaterThan(refused);
    expect(script.split(`'${APP}'`)).toHaveLength(2);
    expect(script).not.toMatch(/^exec /m);
  });

  it("when Chromium still refuses its sandbox for a reason the checks cannot see, shows that instead of nothing", () => {
    const after = script.slice(script.indexOf(start) + start.length);
    expect(after).toBe([
      "status=$?",
      `if [ "$status" -ne 0 ] && grep -Eq '${CHROMIUM_SANDBOX_FAILURE}' '${LOG}' 2>/dev/null; then`,
      `  cat '${LOG}' >&2`,
      `  tell '${unexplainedSandboxReason(LOG).replace(/'/g, "'\\''")}'`,
      "fi",
      'exit "$status"',
      "",
    ].join("\n"));
    expect(CHROMIUM_SANDBOX_FAILURE).toContain("No usable sandbox");
    expect(unexplainedSandboxReason(LOG)).toContain(LOG);
    expect(unexplainedSandboxReason(LOG)).toContain("docs/linux.md");
  });

  it("without libfuse 2, starts the AppImage extracted, unless the user chose otherwise", () => {
    const tail = script.slice(script.indexOf("has_libfuse2() {"));
    expect(tail).toContain(libfuse2LauncherLines().join("\n"));
    expect(tail).toContain("if [ -z \"${APPIMAGE_EXTRACT_AND_RUN:-}\" ] && ! has_libfuse2; then\n");
    expect(tail).toContain("  export APPIMAGE_EXTRACT_AND_RUN=1\n");
    expect(tail.indexOf("has_libfuse2() {")).toBeLessThan(tail.indexOf(start));
  });

  it("gives the AppArmor profile's install commands, or the machine-wide switch when there is no profile", () => {
    expect(script).toContain(apparmorProfileCommands(PROFILE).replace(/'/g, "'\\''"));
    const noProfile = sandboxLauncherScript({ appImage: APP, profileSource: null, log: LOG });
    expect(noProfile).toContain("sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0");
    expect(noProfile).not.toContain("apparmor_parser");
  });

  it("keeps a path with a quote one shell word", () => {
    const odd = "/home/o'brien/.local/share/local-agent-x/Local-Agent-X.AppImage";
    expect(sandboxLauncherScript({ appImage: odd, profileSource: null, log: LOG }))
      .toContain(`'/home/o'\\''brien/.local/share/local-agent-x/Local-Agent-X.AppImage' "$@" 2>'${LOG}'\n`);
  });
});

describe("the launcher and the app's own dialog give the same remedy", () => {
  it("both read one source: the installer's copy and the app's copy come from the same contract file", () => {
    // The app's dialog (desktop/src/linux-sandbox-check.ts) imports
    // desktop/src/contract/linux-install.ts; the launcher, linux-install.mjs.
    // Both are generated from src/desktop-contract/linux-install.ts, and
    // `npm run build` fails while either differs from it.
    const source = "src/desktop-contract/linux-install.ts";
    expect(INSTALLER_COPIES).toContainEqual({ source, copy: "scripts/installer/linux-install.mjs" });
    expect(join(SOURCE_DIR, "linux-install.ts")).toBe(resolve(source));
    expect(readFileSync(join(COPY_DIR, "linux-install.ts"), "utf-8").replace(/\r\n/g, "\n"))
      .toBe(`// GENERATED from src/desktop-contract/linux-install.ts by scripts/check-desktop-contract.mjs --sync. Do not edit.\n${readFileSync(source, "utf-8").replace(/\r\n/g, "\n")}`);
    const dialog = readFileSync("desktop/src/linux-sandbox-check.ts", "utf-8");
    expect(dialog).toContain('from "./contract/linux-install"');
    expect(dialog).not.toMatch(/export (const|function) (APPARMOR_PROFILE_TARGET|apparmorProfileCommands|apparmorProfileLoaded)\b/);
    expect(linuxDesktopPaths("/home/ada").apparmorProfile).toBe(join("/home/ada", ".local", "share", "local-agent-x", "local-agent-x.apparmor"));
  });

  it("count the profile as allowing the sandbox when installed, and loaded where that can be read", () => {
    const unreadable = () => { throw Object.assign(new Error("EACCES"), { code: "EACCES" }); };
    const cases = [
      { exists: () => false, readProfiles: () => "local-agent-x (unconfined)\n", expected: false },
      { exists: () => true, readProfiles: unreadable, expected: true },
      { exists: () => true, readProfiles: () => "firefox (unconfined)\nlocal-agent-x (unconfined)\n", expected: true },
      { exists: () => true, readProfiles: () => "firefox (unconfined)\nlocal-agent-x-old (enforce)\n", expected: false },
    ];
    for (const { expected, ...facts } of cases) expect(apparmorProfileLoaded(facts)).toBe(expected);
    expect(apparmorProfileCommands("/home/o'b/p")).toBe(`sudo install -m 644 '/home/o'\\''b/p' ${APPARMOR_PROFILE_TARGET}\nsudo apparmor_parser -r ${APPARMOR_PROFILE_TARGET}`);
  });

  it("the uninstaller says how to remove an installed profile, which needs sudo", () => {
    const uninstaller = readFileSync(join(process.cwd(), "scripts/uninstall/lax-uninstall.sh"), "utf-8");
    expect(uninstaller).toContain(`sudo apparmor_parser -R ${APPARMOR_PROFILE_TARGET}`);
  });
});
