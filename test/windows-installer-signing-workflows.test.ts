import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const workflows = [
  ".github/workflows/installer-release.yml",
  ".github/workflows/installer-rolling.yml",
] as const;

function windowsJob(path: string): string {
  const workflow = readFileSync(resolve(path), "utf8");
  const start = workflow.indexOf("  build-windows");
  const end = workflow.indexOf("\n  build-macos", start);
  expect(start, `${path} has a Windows build job`).toBeGreaterThanOrEqual(0);
  expect(end, `${path} has a macOS job after Windows`).toBeGreaterThan(start);
  return workflow.slice(start, end);
}

function installerReleaseWorkflow(): string {
  return readFileSync(resolve(".github/workflows/installer-release.yml"), "utf8");
}

function rollingInstallerWorkflow(): string {
  return readFileSync(resolve(".github/workflows/installer-rolling.yml"), "utf8");
}

describe("rolling installer freshness contract", () => {
  it("rebuilds when the compiled installer or install-script contract changes", () => {
    const workflow = rollingInstallerWorkflow();
    const trigger = workflow.slice(workflow.indexOf("on:"), workflow.indexOf("\npermissions:"));

    expect(trigger).toMatch(/push:\s+branches:\s+- main/);
    for (const path of [
      "installer/**",
      "scripts/install-common.mjs",
      "scripts/installer/**",
      "scripts/build-mac-installer.sh",
      "scripts/package-signed-mac-update.mjs",
      "scripts/fetch-electron-bundle.mjs",
      "desktop/package.json",
      "desktop/package-lock.json",
      ".github/workflows/installer-rolling.yml",
    ]) {
      expect(trigger).toContain(`- "${path}"`);
    }
    expect(trigger).toContain("workflow_dispatch:");
  });

  it("publishes a fail-closed manifest for the exact bundled Electron runtime", () => {
    const workflow = rollingInstallerWorkflow();
    const publishJob = workflow.slice(workflow.indexOf("  publish-rolling:"));
    const download = publishJob.indexOf("uses: actions/download-artifact@");
    const checkout = publishJob.indexOf("uses: actions/checkout@");
    const generate = publishJob.indexOf("- name: Generate native runtime manifest");
    const release = publishJob.indexOf("uses: softprops/action-gh-release@");

    expect(download).toBeGreaterThanOrEqual(0);
    expect(download).toBeGreaterThan(checkout);
    expect(generate).toBeGreaterThan(download);
    expect(release).toBeGreaterThan(generate);
    expect(publishJob).toContain("ref: ${{ github.sha }}");
    expect(publishJob).toContain('lock.packages?.["node_modules/electron"]?.version');
    expect(publishJob).toContain("https://releases.electronjs.org/releases.json");
    expect(publishJob).toContain("if (!response.ok)");
    expect(publishJob).toContain("if (!Array.isArray(releases))");
    expect(publishJob).toContain("entry?.version === electronVersion");
    expect(publishJob).toContain("release?.chrome");
    expect(publishJob).toContain("const versionPattern = /^\\d+(?:\\.\\d+)+$/");
    expect(publishJob).toContain(
      "const manifest = { schemaVersion: 1, electronVersion, chromiumVersion }",
    );
    expect(publishJob).toContain('writeFile("runtime-manifest.json"');
    expect(publishJob).toMatch(/files:\s+\|[\s\S]*^\s+runtime-manifest\.json$/m);
  });

  it("keeps the Ollama selection wired through the GUI and install script", () => {
    const view = readFileSync(resolve("installer/Views/MainWindow.axaml"), "utf8");
    const viewModel = readFileSync(resolve("installer/ViewModels/MainWindowViewModel.cs"), "utf8");
    const process = readFileSync(resolve("installer/Services/InstallProcess.cs"), "utf8");
    const script = readFileSync(resolve("scripts/installer/contract.mjs"), "utf8");

    expect(view).toContain('IsChecked="{Binding InstallOllama}"');
    expect(view).toContain('IsChecked="{Binding InstallOllamaMemoryModel}"');
    expect(viewModel).toContain("_process.Start(_repoRoot, _source.ResolvedCommit, InstallOllama, InstallOllamaMemoryModel, EnableManualReports)");
    expect(view).toContain('IsChecked="{Binding EnableManualReports}"');
    expect(process).toContain('psi.Environment["LAX_INSTALL_MANUAL_REPORTS"] = enableManualReports ? "1" : "0"');
    expect(process).toContain('psi.Environment["LAX_INSTALL_OLLAMA"] = installOllama ? "1" : "0"');
    expect(process).toContain('psi.Environment["LAX_INSTALL_OLLAMA_MEMORY_MODEL"] = installOllamaMemoryModel ? "1" : "0"');
    expect(script).toContain('env.LAX_INSTALL_OLLAMA === "1"');
    expect(script).toContain('env.LAX_INSTALL_OLLAMA_MEMORY_MODEL === "1"');
  });
});

describe.each(workflows)("%s Windows release signing", (path) => {
  it("requires every signing input before building", () => {
    const job = windowsJob(path);
    const gate = job.indexOf("- name: Require Windows release signing configuration");
    const build = job.indexOf("dotnet publish installer/Installer.csproj");

    expect(gate).toBeGreaterThanOrEqual(0);
    expect(gate).toBeLessThan(build);
    expect(job).toContain("if ($missing.Count -gt 0)");
    expect(job).toContain("Windows release signing configuration is incomplete");
    expect(job).toContain("exit 1");
    for (const setting of [
      "AZURE_SIGN_TENANT_ID",
      "AZURE_SIGN_CLIENT_ID",
      "AZURE_SIGN_CLIENT_SECRET",
      "AZURE_SIGN_ENDPOINT",
      "AZURE_SIGN_ACCOUNT",
      "AZURE_SIGN_CERT_PROFILE",
      "WIN_SIGN_EXPECTED_SUBJECT",
    ]) {
      expect(job).toContain(`${setting} = $env:${setting}`);
    }
  });

  it("signs and verifies before the only artifact upload", () => {
    const job = windowsJob(path);
    const sign = job.indexOf("uses: azure/artifact-signing-action@v2");
    const verify = job.indexOf("- name: Verify signing identity (fail-closed on cert drift)");
    const upload = job.indexOf("uses: actions/upload-artifact@");

    expect(sign).toBeGreaterThanOrEqual(0);
    expect(verify).toBeGreaterThan(sign);
    expect(upload).toBeGreaterThan(verify);
    expect(job.indexOf("uses: actions/upload-artifact@", upload + 1)).toBe(-1);
    expect(job).not.toMatch(/\n\s+if:.*AZURE_SIGN/);
  });

  it("builds, signs and verifies the cage helper before the installer embeds it", () => {
    // A first-time install provisions the shell cage from the helper the
    // installer carries (Installer.csproj embeds installer/srt-win-bundle/*.exe;
    // scripts/installer/windows-cage-step.mjs runs it). A lane that publishes
    // the installer without staging the helper ships an install whose agent
    // shells run unconfined — the rolling lane did exactly that until 2026-09-30.
    const job = windowsJob(path);
    const build = job.indexOf("cargo build --release --manifest-path packages/srt-win/Cargo.toml");
    const sign = job.indexOf("files: ${{ github.workspace }}\\packages\\srt-win\\target\\release\\srt-win.exe");
    const verify = job.indexOf("- name: Verify the cage helper's signature and stage it for embedding");
    const stage = job.indexOf("Copy-Item -LiteralPath $exe -Destination installer/srt-win-bundle/srt-win.exe -Force");
    const publish = job.indexOf("dotnet publish installer/Installer.csproj");

    expect(build).toBeGreaterThanOrEqual(0);
    expect(sign).toBeGreaterThan(build);
    expect(verify).toBeGreaterThan(sign);
    expect(stage).toBeGreaterThan(verify);
    expect(publish).toBeGreaterThan(stage);
    // The helper is held to the same signer as the installer, fail-closed.
    expect(job.slice(verify, stage)).toContain("$sig.SignerCertificate.Subject -cne $env:WIN_SIGN_EXPECTED_SUBJECT");
  });

  it("requires a valid timestamped signature and exact expected subject", () => {
    const job = windowsJob(path);

    expect(job).toContain("$sig.Status -ne 'Valid'");
    expect(job).toContain("$null -eq $sig.TimeStamperCertificate");
    expect(job).toContain("$subj -cne $want");
    expect(job).not.toContain("$subj -notlike");
    expect(job).toContain("timestamp-rfc3161: http://timestamp.acs.microsoft.com");
    expect(job).toContain("timestamp-digest: SHA256");
  });
});

describe("versioned installer release tag contract", () => {
  it("requires an explicit existing tag for manual rebuilds", () => {
    const workflow = installerReleaseWorkflow();
    const installerProject = readFileSync(resolve("installer/Installer.csproj"), "utf8");
    const canonicalPattern = installerProject.match(
      /Regex\]::IsMatch\('\$\(InstallerSourceTag\)', '([^']+)'\)/,
    )?.[1];
    const windowsPattern = workflow.match(
      /\$env:RELEASE_TAG -cnotmatch '([^']+)'/,
    )?.[1];

    expect(workflow).toMatch(/push:\s+tags:\s+- 'v\*'/);
    expect(workflow).toMatch(
      /workflow_dispatch:\s+inputs:\s+tag:\s+description: [^\n]*lowercase v followed by a digit[^\n]*\s+required: true\s+type: string/,
    );
    expect(workflow).toContain("RELEASE_TAG: ${{ inputs.tag || github.ref_name }}");
    expect(canonicalPattern).toBe("^v[0-9][0-9A-Za-z._-]*$");
    expect(windowsPattern).toBe(canonicalPattern);
    expect(workflow).toContain('[[ ! "$RELEASE_TAG" =~ ^v[0-9][0-9A-Za-z._-]*$ ]]');
    const validTag = new RegExp(windowsPattern!);
    expect(validTag.test("v0.5.3")).toBe(true);
    expect(validTag.test("V0.5.3")).toBe(false);
    expect(validTag.test("v")).toBe(false);
    expect(validTag.test("vbeta")).toBe(false);
    expect(validTag.test("version-1")).toBe(false);
    expect(validTag.test("v1 bad")).toBe(false);
    expect(validTag.test("v1/other")).toBe(false);
    expect(validTag.test("v١")).toBe(false);
    expect(validTag.test("main")).toBe(false);
    expect(validTag.test("24ae723f93286018")).toBe(false);
  });

  it("checks out and embeds the same canonical tag in both installers", () => {
    const workflow = installerReleaseWorkflow();

    expect(
      workflow.match(/ref: refs\/tags\/\$\{\{ env\.RELEASE_TAG \}\}/g),
    ).toHaveLength(1);
    expect(
      workflow.match(/ref: \$\{\{ needs\.release-gate\.outputs\.source_sha \}\}/g),
    ).toHaveLength(2);
    expect(workflow).not.toMatch(/^\s+ref: \$\{\{ env\.RELEASE_TAG \}\}$/m);
    expect(workflow).toContain("-p:InstallerSourceTag=$env:RELEASE_TAG");
    expect(workflow).toContain("INSTALLER_SOURCE_TAG: ${{ env.RELEASE_TAG }}");
    expect(workflow).not.toContain("InstallerSourceTag=${{ github.ref_name }}");
    expect(workflow).not.toContain("INSTALLER_SOURCE_TAG: ${{ github.ref_name }}");
  });

  it("attaches signed artifacts to that exact versioned release", () => {
    const workflow = installerReleaseWorkflow();
    const attachJob = workflow.slice(workflow.indexOf("  attach-to-release:"));

    expect(attachJob).toContain("tag_name: ${{ env.RELEASE_TAG }}");
    expect(attachJob).toContain("make_latest: false");
    expect(attachJob).toContain(
      "dist/windows-installer/Install Local Agent X Windows Installer.exe",
    );
    expect(attachJob).toContain(
      "dist/macos-installer/Install Local Agent X Mac Installer.dmg",
    );
  });
});

it("retains unsigned local desktop packaging as the development path", () => {
  const desktopPackage = JSON.parse(readFileSync(resolve("desktop/package.json"), "utf8")) as {
    scripts: Record<string, string>;
    build: { win: { sign: boolean } };
  };

  expect(desktopPackage.build.win.sign).toBe(false);
  expect(desktopPackage.scripts.pack).toContain("electron-builder --dir");
  expect(desktopPackage.scripts.dist).toContain("electron-builder");
});

describe("native desktop auto-update package contract", () => {
  const desktopPackage = JSON.parse(readFileSync(resolve("desktop/package.json"), "utf8")) as {
    version: string;
    dependencies: Record<string, string>;
    build: {
      artifactName: string;
      publish: Array<{
        provider: string;
        url: string;
        channel: string;
        useMultipleRangeRequest: boolean;
      }>;
      win: { target: string; executableName: string; sign: boolean };
      nsis: { oneClick: boolean; allowToChangeInstallationDirectory: boolean };
      mac: {
        target: string[];
        hardenedRuntime: boolean;
        entitlements: string;
        entitlementsInherit: string;
        notarize: { teamId: string };
      };
      dmg: { writeUpdateInfo: boolean };
    };
  };
  const desktopLock = JSON.parse(readFileSync(resolve("desktop/package-lock.json"), "utf8")) as {
    packages: Record<string, { version?: string; dependencies?: Record<string, string> }>;
  };

  it("uses one pinned updater runtime and stable generic GitHub feed", () => {
    const updaterVersion = desktopPackage.dependencies["electron-updater"];

    expect(updaterVersion).toBe("6.6.2");
    expect(desktopLock.packages[""].dependencies?.["electron-updater"]).toBe(updaterVersion);
    expect(desktopLock.packages["node_modules/electron-updater"].version).toBe(updaterVersion);
    expect(desktopPackage.build.publish).toEqual([{
      provider: "generic",
      url: "https://github.com/Local-Agent-X/Local-Agent-X/releases/download/desktop-stable",
      channel: "latest",
      useMultipleRangeRequest: false,
    }]);
    expect(desktopPackage.version).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("emits deterministic native assets without colliding with migration installers", () => {
    expect(desktopPackage.build.artifactName)
      .toBe("Local-Agent-X-Desktop-${version}-${os}-${arch}.${ext}");
    expect(desktopPackage.build.artifactName).not.toContain("Installer");
    expect(desktopPackage.build.win.target).toBe("nsis");
    expect(desktopPackage.build.win.executableName).toBe("LocalAgentX");
    expect(desktopPackage.build.mac.target).toEqual(["dmg", "zip"]);
  });

  it("keeps updater-compatible targets and the existing signing safeguards", () => {
    expect(desktopPackage.build.nsis).toEqual({
      oneClick: true,
      allowToChangeInstallationDirectory: false,
      // d8e77648: uninstall registration moved into the NSIS include so it
      // ships with every update payload instead of dying with the source tree.
      include: "build/installer.nsh",
    });
    expect(desktopPackage.build.mac.hardenedRuntime).toBe(true);
    expect(desktopPackage.build.mac.entitlements).toBe("build/entitlements.mac.plist");
    expect(desktopPackage.build.mac.entitlementsInherit).toBe("build/entitlements.mac.plist");
    expect(desktopPackage.build.mac.notarize.teamId).toBe("CHV92LAWAZ");
    expect(desktopPackage.build.dmg.writeUpdateInfo).toBe(false);
    expect(desktopPackage.build.win.sign).toBe(false);
  });
});

describe("signed native desktop rolling release contract", () => {
  const workflow = rollingInstallerWorkflow();
  const windows = windowsJob(".github/workflows/installer-rolling.yml");
  const macStart = workflow.indexOf("  build-macos-rolling:");
  const publishStart = workflow.indexOf("  publish-rolling:");
  const mac = workflow.slice(macStart, publishStart);
  const publish = workflow.slice(publishStart);

  it("rebuilds both native platforms whenever shipped desktop code changes", () => {
    const trigger = workflow.slice(workflow.indexOf("on:"), workflow.indexOf("\npermissions:"));

    expect(trigger).toContain('- "desktop/src/**"');
    expect(trigger).toContain('- "desktop/build/**"');
    expect(windows).toContain("npm --prefix .. ci");
    expect(mac).toContain("npm --prefix .. ci");
    expect(windows).toContain("electron-builder --win nsis --x64 --publish never");
    expect(mac).toContain("electron-builder --mac dmg zip --arm64 --publish never");
  });

  // 2026-10-21: an `npm ci` cut off by a network reset did not stop the
  // PowerShell step; the build ran without electron and `npx` fetched the
  // newest electron-builder, which rejected the config.
  it("stops on a failed native command, retries an install, and runs only the pinned electron-builder", () => {
    expect(windows).toContain("$PSNativeCommandUseErrorActionPreference = $true");
    expect(windows).toContain("Invoke-WithRetry { npm --prefix .. ci }");
    expect(windows).toContain("Invoke-WithRetry { npm ci }");
    // A program another process still has open cannot be signed; packaging is tried again whole.
    expect(windows).toMatch(/Invoke-WithRetry \{\r?\n\s+npx --no-install electron-builder --win nsis/);
    expect(mac).toContain("set -euo pipefail");
    expect(mac).toContain("retry npm --prefix .. ci");
    expect(mac).toContain("retry npm ci");
    for (const job of [windows, mac]) {
      expect(job).toContain("npx --no-install electron-builder");
      expect(job).not.toMatch(/npx electron-builder/);
    }
  });

  it("has electron-builder sign Windows bytes before it creates publishable metadata", () => {
    const build = windows.indexOf("electron-builder --win nsis --x64 --publish never");
    const verify = windows.indexOf("Verify signed Windows desktop package before publishing metadata");
    const upload = windows.indexOf("uses: actions/upload-artifact@");

    expect(build).toBeGreaterThanOrEqual(0);
    expect(verify).toBeGreaterThan(build);
    expect(upload).toBeGreaterThan(verify);
    expect(windows).toContain("AZURE_TENANT_ID: ${{ secrets.AZURE_SIGN_TENANT_ID }}");
    expect(windows).toContain("AZURE_CLIENT_ID: ${{ secrets.AZURE_SIGN_CLIENT_ID }}");
    expect(windows).toContain("AZURE_CLIENT_SECRET: ${{ secrets.AZURE_SIGN_CLIENT_SECRET }}");
    expect(windows).toContain("--config.win.azureSignOptions.endpoint=");
    expect(windows).toContain("--config.win.azureSignOptions.certificateProfileName=");
    expect(windows).toContain("--config.win.azureSignOptions.codeSigningAccountName=");
    expect(windows).toContain('desktop/release/win-unpacked/LocalAgentX.exe');
    expect(windows).toContain('foreach ($path in @($installedExecutable, $expectedPackage))');
    expect(windows).toContain("$sig.Status -ne 'Valid'");
    expect(windows).toContain("$null -eq $sig.TimeStamperCertificate");
    expect(windows).toContain("$sig.SignerCertificate.Subject -cne $env:WIN_SIGN_EXPECTED_SUBJECT");
    expect(windows).not.toContain("CSC_IDENTITY_AUTO_DISCOVERY=false");
  });

  it("fails closed unless the macOS app is Developer ID signed and notarized", () => {
    const build = mac.indexOf("electron-builder --mac dmg zip --arm64 --publish never");
    const repack = mac.indexOf("Repack macOS update ZIP after signing is finalized");
    const verify = mac.indexOf("Verify signed and notarized macOS desktop package before publishing metadata");
    const upload = mac.indexOf("uses: actions/upload-artifact@");

    expect(mac).toContain("- name: Require macOS release signing configuration");
    expect(mac).toContain("MAC_EXPECTED_TEAM_ID");
    expect(mac).toContain("MACOS_SIGN_IDENTITY: ${{ secrets.MACOS_SIGN_IDENTITY }}");
    expect(mac).toContain('export CSC_NAME="${MACOS_SIGN_IDENTITY#Developer ID Application: }"');
    expect(mac).toContain('export APPLE_API_KEY="$API_KEY_PATH"');
    expect(mac).toContain("APPLE_API_KEY_ID: ${{ secrets.MACOS_API_KEY_ID }}");
    expect(mac).toContain("APPLE_API_ISSUER: ${{ secrets.MACOS_API_ISSUER_ID }}");
    expect(repack).toBeGreaterThan(build);
    expect(verify).toBeGreaterThan(repack);
    expect(verify).toBeGreaterThan(build);
    expect(upload).toBeGreaterThan(verify);
    expect(mac).toContain("codesign --verify --deep --strict");
    expect(mac).toContain('if [ "$GOT" != "$MAC_EXPECTED_TEAM_ID" ]');
    expect(mac).toContain('xcrun stapler validate "$APP"');
    expect(mac).toContain('spctl --assess --type execute --verbose=2 "$APP"');
    expect(mac).toContain("scripts/package-signed-mac-update.mjs");
    expect(mac).not.toContain("CSC_IDENTITY_AUTO_DISCOVERY=false");
  });

  it("rebuilds the macOS update archive only from the finalized app and verifies the extracted ZIP", () => {
    const script = readFileSync(resolve("scripts/package-signed-mac-update.mjs"), "utf8");
    const verifyFinalApp = script.indexOf('run("codesign", ["--verify", "--deep", "--strict", "--verbose=2", appPath])');
    const createZip = script.indexOf('run("ditto", ["-c", "-k", "--sequesterRsrc", "--keepParent", appPath, zipPath])');
    const extractZip = script.indexOf('run("ditto", ["-x", "-k", zipPath, verifyRoot])');
    const verifyExtractedApp = script.indexOf('run("codesign", ["--verify", "--deep", "--strict", "--verbose=2", extractedApp])');
    const writeMetadata = script.indexOf("writeFileSync(metadataPath");

    expect(verifyFinalApp).toBeGreaterThanOrEqual(0);
    expect(createZip).toBeGreaterThan(verifyFinalApp);
    expect(extractZip).toBeGreaterThan(createZip);
    expect(verifyExtractedApp).toBeGreaterThan(extractZip);
    expect(writeMetadata).toBeGreaterThan(verifyExtractedApp);
    expect(script).toContain('run(appBuilderPath, ["blockmap"');
  });

  it("publishes one fixed update feed only after both signed platform jobs succeed", () => {
    const stable = publish.indexOf("- name: Publish signed native desktop update feed");
    const rolling = publish.indexOf("- name: Publish/refresh the `rolling` pre-release");

    // c3ad7912: publish-rolling is the only job that writes the fleet updater
    // feed, so it additionally gates on the blocking test suite (gate-tests) —
    // a red suite must not be able to publish to a single user's updater.
    expect(publish).toContain("needs: [build-windows-rolling, build-macos-rolling, gate-tests]");
    const gateTests = workflow.slice(workflow.indexOf("  gate-tests:"), publishStart);
    expect(gateTests).toContain("npm run test:unit");
    expect(gateTests).toContain("npm run test:desktop");
    expect(gateTests).toMatch(
      /- name: Install desktop dependencies\s+working-directory: desktop\s+run: npm ci/,
    );
    expect(gateTests.indexOf("- name: Install desktop dependencies"))
      .toBeLessThan(gateTests.indexOf("npm run test:desktop"));
    expect(stable).toBeGreaterThanOrEqual(0);
    expect(rolling).toBeGreaterThan(stable);
    expect(publish).toContain("tag_name: desktop-stable");
    expect(publish).toContain("make_latest: false");
    for (const asset of [
      "Local-Agent-X-Desktop-*-win-x64.exe",
      "Local-Agent-X-Desktop-*-win-x64.exe.blockmap",
      "latest.yml",
      "Local-Agent-X-Desktop-*-mac-arm64.zip",
      "Local-Agent-X-Desktop-*-mac-arm64.zip.blockmap",
      "Local-Agent-X-Desktop-*-mac-arm64.dmg",
      "latest-mac.yml",
    ]) {
      expect(publish).toContain(asset);
    }
    expect(publish).toContain("tag_name: rolling");
    expect(publish).toContain("Install Local Agent X Windows Installer.exe");
    expect(publish).toContain(
      "dist/macos-installer-rolling/installer/dist-mac/Install Local Agent X Mac Installer.dmg",
    );
  });
});

describe("Linux desktop rolling release contract", () => {
  const workflow = rollingInstallerWorkflow().replace(/\r\n/g, "\n");
  const smokeScript = readFileSync(resolve("scripts/linux-desktop-smoke/smoke.sh"), "utf8");
  const job = (name: string): string => {
    const start = workflow.indexOf(`\n  ${name}:\n`);
    expect(start, `the workflow has a ${name} job`).toBeGreaterThanOrEqual(0);
    const next = workflow.slice(start + 1).search(/\n  [a-z][a-z-]*:\n/);
    return next < 0 ? workflow.slice(start) : workflow.slice(start, start + 1 + next);
  };
  const step = (from: string, name: string): string => {
    const start = from.indexOf(`- name: ${name}`);
    expect(start, `step "${name}"`).toBeGreaterThanOrEqual(0);
    const next = from.indexOf("\n      - ", start + 1);
    return next < 0 ? from.slice(start) : from.slice(start, next);
  };
  const linux = job("build-linux-rolling");
  const publish = job("publish-rolling");
  const publishLinux = job("publish-linux");

  it("builds the x64 AppImage only after the test gate, with the pinned electron-builder", () => {
    expect(workflow.indexOf("\n  build-linux-rolling:\n")).toBeGreaterThan(workflow.indexOf("\n  gate-tests:\n"));
    expect(linux).toContain("needs: [number-build, gate-tests]");
    expect(linux).toContain("if: needs.number-build.outputs.publish == 'true'");
    expect(linux).toContain("retry npm --prefix .. ci");
    expect(linux).toContain("retry npm ci");
    expect(linux).toContain("npx --no-install electron-builder --linux AppImage --x64 --publish never");
    expect(linux).not.toMatch(/npx electron-builder/);
    for (const strict of ["FFMPEG_STAGE_STRICT", "RIPGREP_STAGE_STRICT", "WHISPER_FETCH_STRICT"]) {
      expect(linux).toContain(`${strict}: "1"`);
    }
  });

  // ubuntu-latest moved to 26.04, whose glibc the rebuilt pty.node then needed,
  // and the AppImage died at start on 24.04 (run 46554703410). The build image
  // is the oldest Linux the app starts on, so it is named, and it is the image
  // the AppArmor launch test runs on.
  it("runs every Linux desktop job on an explicit Ubuntu image, building on the one it is launch-tested on", () => {
    const runsOn = (name: string): string => {
      const lines = job(name).split("\n").filter((line) => line.startsWith("    runs-on: "));
      expect(lines, `${name} has one runs-on`).toHaveLength(1);
      return lines[0].slice("    runs-on: ".length).trim();
    };
    for (const name of ["build-linux-rolling", "smoke-linux-apparmor", "publish-linux"]) {
      expect(runsOn(name), name).toBe("ubuntu-24.04");
    }
    expect(runsOn("build-linux-rolling")).toBe(runsOn("smoke-linux-apparmor"));
    expect(linux).toContain("github.com/actions/runner-images/issues/14254");
  });

  it("smoke-launches it under a virtual display with the Chromium sandbox on, before uploading it", () => {
    const build = linux.indexOf("electron-builder --linux AppImage");
    const verify = linux.indexOf("- name: Verify the Linux desktop package before publishing metadata");
    const smokeAt = linux.indexOf("- name: Smoke-launch the AppImage with Chromium's sandbox on");
    const upload = linux.indexOf("uses: actions/upload-artifact@");
    expect(verify).toBeGreaterThan(build);
    expect(smokeAt).toBeGreaterThan(verify);
    expect(upload).toBeGreaterThan(smokeAt);

    const smoke = step(linux, "Smoke-launch the AppImage with Chromium's sandbox on");
    expect(smoke).toContain("retry sudo apt-get install -y -qq xvfb");
    expect(smoke).toContain("sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0");
    expect(smoke).toContain('bash scripts/linux-desktop-smoke/smoke.sh \\\n            appimage "desktop/release/Local-Agent-X-Desktop-${VERSION}-linux-x64.AppImage"');
    // The flag is only ever named in the step's comments, never passed.
    for (const line of smoke.split("\n").filter((each) => each.includes("--no-sandbox"))) {
      expect(line.trim().startsWith("#"), line).toBe(true);
    }
  });

  it("keeps the logs and crash dumps of a launch test that fails, in both jobs that launch the app", () => {
    const kept = [
      [step(linux, "Keep the launch tests' logs and crash dumps when one fails"), ["lax-linux-smoke", "lax-linux-launcher-smoke"]],
      [step(job("smoke-linux-apparmor"), "Keep the launch test's logs when it fails"), ["lax-linux-apparmor-smoke"]],
    ] as const;
    for (const [upload, directories] of kept) {
      expect(upload).toContain("if: failure()\n");
      expect(upload).toContain("include-hidden-files: true");
      for (const directory of directories) {
        expect(upload).toContain(`            \${{ runner.temp }}/${directory}\n`);
        expect(workflow).toContain(`LAX_SMOKE_DIR="\${RUNNER_TEMP}/${directory}"`);
      }
    }
  });

  it("counts a launch only when the app is ready, nothing has --no-sandbox and a renderer has its own user namespace", () => {
    const appimage = smokeScript.slice(smokeScript.indexOf("smoke_appimage() {"));
    expect(appimage).toMatch(/launch "the AppImage, extracted" ready "\^\$WORK\/appimage_extracted_\[\^\/\]\*\/" "\$WORK\/launch\.log" \\\n {4}env HOME="\$WORK\/home" TMPDIR="\$WORK" APPIMAGE_EXTRACT_AND_RUN=1 xvfb-run -a "\$appimage"\n/);
    // Ready is the desktop updater's first line, and on an AppImage it is live.
    expect(smokeScript).toContain("READY='[native-updater] '");
    expect(smokeScript).toContain('grep -Fq "[native-updater] unavailable" "$log"');
    expect(smokeScript).toContain("No usable sandbox");
    expect(smokeScript).toContain('proc_read link "/proc/$browser/ns/user"');
    expect(smokeScript).toContain('proc_read link "/proc/$renderer/ns/user"');
    expect(smokeScript).toContain('[ "$browser_ns" = "$renderer_ns" ]');
    expect(smokeScript).toMatch(/sandbox\) error "\$name: Chromium's sandbox could not start/);
    expect(smokeScript).toMatch(/if \[ -n "\$unsandboxed" \]; then error "\$name: an app process ran with --no-sandbox/);
    // The flag is only ever looked for, never passed.
    for (const line of smokeScript.split("\n").filter((each) => each.includes("--no-sandbox"))) {
      expect(line, line).toMatch(/^NO_SANDBOX=|^\s*#|case " \$args " in \*" --no-sandbox "\*\)|error "\$name: .*--no-sandbox/);
    }
  });

  it("tests the installed AppImage on stock Ubuntu 24.04 with the AppArmor restriction on, a warning until Linux publishing is on", () => {
    const apparmor = job("smoke-linux-apparmor");
    expect(apparmor).toContain("needs: [number-build, build-linux-rolling]");
    expect(apparmor).toContain("if: needs.number-build.outputs.publish == 'true'");
    expect(apparmor).toContain("runs-on: ubuntu-24.04\n");
    expect(apparmor).toContain("continue-on-error: ${{ vars.LINUX_DESKTOP_PUBLISH != 'true' }}\n");
    expect(apparmor).toContain("retry sudo apt-get install -y -qq xvfb libfuse2t64 fuse3");
    expect(apparmor).toContain('bash scripts/linux-desktop-smoke/smoke.sh \\\n            installed "${built[0]}" linux-desktop/latest-linux.yml');
    // The restriction is never lifted here.
    expect(apparmor).not.toContain("sysctl -w");
    expect(apparmor).not.toMatch(/^\s+[^#\s].*--no-sandbox/m);
    const warning = step(apparmor, "Say that Linux downloads stay off");
    expect(warning).toContain("if: failure() && vars.LINUX_DESKTOP_PUBLISH != 'true'");
    expect(warning).toContain("::warning title=Linux desktop downloads stay off::");
    // Once publishing is on, the job is required: publish-linux waits for it.
    expect(publishLinux).toContain("needs: [publish-rolling, build-linux-rolling, smoke-linux-apparmor]");
  });

  it("checks the restriction is on, installs with the installer's own module and commands, and launches FUSE-mounted and extracted", () => {
    const installed = smokeScript.slice(smokeScript.indexOf("smoke_installed() {"), smokeScript.indexOf("\nusage="));
    const order = [
      'restricted=$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns',
      'if [ "$restricted" != 1 ]; then',
      'install_app "$appimage" "$metadata" "$commands"',
      "installed=$(installed_path appImage)",
      "launcher=$(installed_path launcher)",
      'launch "control: the installed AppImage run directly, without the profile" refused',
      'if env -u DISPLAY -u WAYLAND_DISPLAY -u DBUS_SESSION_BUS_ADDRESS HOME="$home" "$launcher"',
      'sh -ex "$commands"',
      // Through the launcher the app's error output is in the launcher's log.
      "APP_STDERR=$(installed_path launchLog)",
      "launch \"the menu entry's launcher, mounted with FUSE\" ready '/\\.mount_[^/]*/'",
      "launch \"the menu entry's launcher, extracted (APPIMAGE_EXTRACT_AND_RUN=1)\" ready '/appimage_extracted_[^/]*/'",
      // Run directly, with the profile: the launcher told apart from the profile.
      'APP_STDERR=""',
      "launch \"the installed AppImage run directly, with the profile\" ready '/appimage_extracted_[^/]*/' \"$WORK/direct.log\" \\\n    env HOME=\"$home\" APPIMAGE_EXTRACT_AND_RUN=1 xvfb-run -a \"$installed\" || status=1",
    ].map((text) => {
      const at = installed.indexOf(text);
      expect(at, text).toBeGreaterThanOrEqual(0);
      return at;
    });
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(installed).not.toContain("sysctl -w");
    expect(installed).toContain("env HOME=\"$home\" xvfb-run -a \"$launcher\"");
    expect(installed).toContain("trap remove_profile EXIT");

    const installer = readFileSync(resolve("scripts/linux-desktop-smoke/install-app.mjs"), "utf8");
    expect(installer).toContain('import { installLinuxDesktop, linuxDesktopPaths } from "../installer/linux-desktop.mjs";');
    expect(installer).toContain('import { apparmorProfileCommands } from "../installer/linux-install.mjs";');
    expect(installer).toContain("writeFileSync(commandsOut, `${apparmorProfileCommands(paths.apparmorProfile)}\\n`);");
    // Where the app went, the launcher and its log come from the installer's
    // own paths, never a copy in the script.
    expect(installer).toContain("writeFileSync(pathsOut, installedPathsFile(paths));");
    const install = smokeScript.slice(smokeScript.indexOf("install_app() {"), smokeScript.indexOf("\n}\n", smokeScript.indexOf("install_app() {")));
    expect(install).toContain('node "$HERE/install-app.mjs" "$APP_HOME" "$appimage" "$metadata" "$commands" "$WORK/installed-paths"');
    expect(smokeScript).not.toContain(".local/share/local-agent-x");
  });

  it("starts the installed app through the launcher with no restriction, in the build job after the AppImage's own smoke", () => {
    expect(smokeScript).toMatch(/\nusage="usage: smoke\.sh appimage <AppImage> \| smoke\.sh launcher <AppImage> <latest-linux\.yml> \| smoke\.sh installed <AppImage> <latest-linux\.yml>"\n/);
    expect(smokeScript).toContain('  launcher)\n    [ $# -eq 3 ] || { error "$usage"; exit 2; }\n    smoke_launcher "$2" "$3"\n');
    const launcher = smokeScript.slice(smokeScript.indexOf("smoke_launcher() {"), smokeScript.indexOf("\n}\n", smokeScript.indexOf("smoke_launcher() {")));
    const order = [
      'install_app "$appimage" "$metadata" "$WORK/apparmor-commands.sh"',
      "launcher=$(installed_path launcher)",
      "APP_STDERR=$(installed_path launchLog)",
      "launch \"the menu entry's launcher, with no restriction on user namespaces\" ready '/(\\.mount_|appimage_extracted_)[^/]*/' \"$WORK/launcher.log\" \\\n    env HOME=\"$APP_HOME\" xvfb-run -a \"$launcher\"",
    ].map((text) => {
      const at = launcher.indexOf(text);
      expect(at, text).toBeGreaterThanOrEqual(0);
      return at;
    });
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(launcher).not.toContain("sysctl");

    const appimageSmoke = linux.indexOf("- name: Smoke-launch the AppImage with Chromium's sandbox on");
    const upload = linux.indexOf("uses: actions/upload-artifact@");
    const launcherAt = linux.indexOf("- name: Smoke-launch the installed AppImage through the menu entry's launcher");
    expect(launcherAt).toBeGreaterThan(appimageSmoke);
    // After the upload, so smoke-linux-apparmor still gets the AppImage when it fails.
    expect(launcherAt).toBeGreaterThan(upload);
    const smoke = step(linux, "Smoke-launch the installed AppImage through the menu entry's launcher");
    expect(smoke).toContain('LAX_SMOKE_DIR="${RUNNER_TEMP}/lax-linux-launcher-smoke" bash scripts/linux-desktop-smoke/smoke.sh \\\n            launcher "desktop/release/Local-Agent-X-Desktop-${VERSION}-linux-x64.AppImage" desktop/release/latest-linux.yml');
    expect(smoke).not.toMatch(/^\s+[^#\s].*--no-sandbox/m);
  });

  it("makes a launch that does not go as expected say why before it is stopped", () => {
    const launchAt = smokeScript.indexOf("\nlaunch() {");
    const launch = smokeScript.slice(launchAt, smokeScript.indexOf("\n}\n", launchAt));
    // A sandbox refusal counts whether Chromium said it on the launch's own
    // output or in the launcher's log.
    const refused = smokeScript.slice(smokeScript.indexOf("refused_sandbox() {"), smokeScript.indexOf("\n}\n", smokeScript.indexOf("refused_sandbox() {")));
    expect(refused).toContain('grep -Eq "$NO_SANDBOX" "$1"');
    expect(refused).toContain('grep -Eq "$NO_SANDBOX" "$APP_STDERR"');
    expect(launch).toContain('if refused_sandbox "$log"; then verdict=sandbox; break; fi');
    expect(launch).not.toContain('grep -Eq "$NO_SANDBOX" "$log"');
    // Chromium's own logging, on every launch.
    expect(smokeScript).toMatch(/\nexport ELECTRON_ENABLE_LOGGING=1\n/);
    expect(smokeScript.indexOf("export ELECTRON_ENABLE_LOGGING=1")).toBeLessThan(launchAt);

    const order = [
      'if [ "$waited" -eq "$EARLY_SNAPSHOT_SECONDS" ]; then',
      'if [ "$as_expected" != yes ]; then explain_launch "$runner" "$browser" "$launched" "$unsandboxed"; fi',
      'stop_launch "$runner" "$browser"',
      'cp "$APP_STDERR" "$stderr_copy"',
      '{ grep -Ev "$EXTRACTION_LINE" "$stderr_copy" || true; } | tail -n 200',
      'new_files "$started"',
    ].map((text) => {
      const at = launch.indexOf(text);
      expect(at, text).toBeGreaterThanOrEqual(0);
      return at;
    });
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(smokeScript).toContain("EARLY_SNAPSHOT_SECONDS=15\n");
    expect(launch).toMatch(/timeout\|exited\) error "\$name: the AppImage never logged that it was ready .*--no-sandbox:\$\{unsandboxed:- none\}/);

    const explain = smokeScript.slice(smokeScript.indexOf("explain_launch() {"), smokeScript.indexOf("\n}\n", smokeScript.indexOf("explain_launch() {")));
    for (const part of ['process_table "$runner"', 'browser_report "$browser"', "${unsandboxed:- none}", 'kernel_messages "$since"', 'app_environment "$browser"']) {
      expect(explain).toContain(part);
    }
    const table = smokeScript.slice(smokeScript.indexOf("process_table() {"), smokeScript.indexOf("\n}\n", smokeScript.indexOf("process_table() {")));
    for (const part of ["ps -o pid=,ppid=,stat=,etime=,nlwp=,wchan:24=", '"/proc/$pid/attr/current"', '"/proc/$pid/ns/user"', '"/proc/$pid/ns/pid"', '"/proc/$pid/cmdline" | cut -c1-300']) {
      expect(table).toContain(part);
    }
    const browser = smokeScript.slice(smokeScript.indexOf("browser_report() {"), smokeScript.indexOf("\n}\n", smokeScript.indexOf("browser_report() {")));
    expect(browser).toContain("grep -E '^(State|Threads|SigBlk|SigIgn|SigCgt):'");
    expect(browser).toContain("0x4000");
    expect(browser).toContain('sudo -n cat "/proc/$browser/stack"');
    expect(smokeScript).toContain(`KERNEL_DENIALS='apparmor="(DENIED|AUDIT)"|userns|segfault'`);
    expect(smokeScript).toContain('sudo -n journalctl -k -q --no-pager --since "@$since"');
    expect(smokeScript).toContain("grep -E '^(XDG_|DBUS_|TMPDIR=|DISPLAY=|WAYLAND_DISPLAY=|HOME=|APPIMAGE|APPDIR=|ELECTRON_)'");
    const files = smokeScript.slice(smokeScript.indexOf("new_files() {"), smokeScript.indexOf("\n}\n", smokeScript.indexOf("new_files() {")));
    expect(files).toContain('for dir in "$APP_HOME/.config" "${XDG_CONFIG_HOME:-}" "$APP_HOME/.lax"; do');
    expect(files).toContain("-newer \"$stamp\"");
    expect(files).toContain("-name '*.dmp'");
    const stop = smokeScript.slice(smokeScript.indexOf("stop_launch() {"), smokeScript.indexOf("\n}\n", smokeScript.indexOf("stop_launch() {")));
    expect(stop).toContain('$(seconds_since "$signalled") s');
    // The ready wait is shortened only by hand, to see the report; the workflow never does.
    expect(smokeScript).toContain("READY_SECONDS=${LAX_SMOKE_READY_SECONDS:-120}");
    expect(workflow).not.toContain("LAX_SMOKE_READY_SECONDS");
  });

  it("keeps the AppArmor launch test's logs when it fails, without the AppImage", () => {
    const apparmor = job("smoke-linux-apparmor");
    const keep = step(apparmor, "Keep the launch test's logs when it fails");
    expect(keep).toContain("if: failure()\n");
    expect(keep).toContain("uses: actions/upload-artifact@");
    expect(keep).toContain("${{ runner.temp }}/lax-linux-apparmor-smoke\n");
    expect(keep).toContain("!${{ runner.temp }}/lax-linux-apparmor-smoke/**/*.AppImage\n");
    expect(keep).toContain("include-hidden-files: true");
    expect(apparmor.indexOf("- name: Keep the launch test's logs when it fails")).toBeGreaterThan(
      apparmor.indexOf("- name: Launch the installed AppImage with the restriction on and the installer's AppArmor profile"),
    );
    expect(apparmor).not.toContain("sysctl -w");
  });

  it("publishes Windows and macOS without waiting for Linux, and names Linux on the rolling release only when it is on", () => {
    expect(publish).toContain("needs: [build-windows-rolling, build-macos-rolling, gate-tests]\n");
    expect(publish).not.toContain("linux-desktop-rolling");
    expect(publish).toContain('pattern: "*-installer-rolling"');
    const rolling = step(publish, "Publish/refresh the `rolling` pre-release");
    expect(rolling).toContain("name: ${{ vars.LINUX_DESKTOP_PUBLISH == 'true' && 'Local Agent X — Latest Install (Windows, macOS, Linux)' || 'Local Agent X — Latest Install (Windows + macOS)' }}");
    // The only Linux words in the release text sit behind the same switch.
    const body = rolling.slice(rolling.indexOf("body: >"), rolling.indexOf("# Featured"));
    for (const line of body.split("\n").filter((each) => /linux|appimage/i.test(each))) {
      expect(line.trim().startsWith("${{ vars.LINUX_DESKTOP_PUBLISH == 'true' && '"), line).toBe(true);
    }
    expect(rolling).not.toContain("AppImage\n");
  });

  it("publishes the AppImage and latest-linux.yml only when LINUX_DESKTOP_PUBLISH is on, after the Windows and macOS publish", () => {
    expect(publishLinux).toMatch(/needs: \[publish-rolling, build-linux-rolling[\],]/);
    expect(publishLinux).toContain("if: vars.LINUX_DESKTOP_PUBLISH == 'true'\n");
    const download = step(publishLinux, "Download the Linux artifact");
    expect(download).toContain("name: linux-desktop-rolling");
    expect(step(publishLinux, "Refuse a feed that would go backwards"))
      .toContain("run: node scripts/desktop-feed-version.mjs guard dist/linux-desktop-rolling/latest-linux.yml");
    const rename = step(publishLinux, "Name the Linux AppImage for its stable download URL");
    expect(rename).toContain('cp "${built[0]}" Local-Agent-X-Desktop-linux-x64.AppImage');

    // Files only, so the release text publish-rolling wrote stays; the
    // AppImage goes up before the metadata that names it.
    const upload = step(publishLinux, "Publish the AppImage to the update feed and the rolling release");
    expect(upload).not.toContain("softprops/");
    const appImage = upload.indexOf('gh release upload desktop-stable --clobber --repo "$GITHUB_REPOSITORY" "$BUILT_APPIMAGE"');
    const metadata = upload.indexOf("gh release upload desktop-stable --clobber --repo \"$GITHUB_REPOSITORY\" dist/linux-desktop-rolling/latest-linux.yml");
    expect(appImage).toBeGreaterThan(0);
    expect(metadata).toBeGreaterThan(appImage);
    expect(upload).toContain('gh release upload rolling --clobber --repo "$GITHUB_REPOSITORY" Local-Agent-X-Desktop-linux-x64.AppImage');
    expect(upload).toContain("GH_TOKEN: ${{ github.token }}");
  });
});
