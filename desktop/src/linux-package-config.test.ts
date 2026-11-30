// The Linux desktop package is an x64 AppImage built from desktop/package.json's
// electron-builder config. These tests hold that config to what the rolling
// workflow builds, what the installer downloads and what the server expects
// to find next to the app (LAX_BUNDLED_BIN_DIR).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

interface Resource { from: string; to: string; filter?: string[] }
interface Target { target: string; arch: string[] }

const pkg = JSON.parse(readFileSync(join(__dirname, "..", "package.json"), "utf-8")) as {
  version: string;
  scripts: Record<string, string>;
  build: {
    artifactName: string;
    mac: { extraResources: Resource[] };
    linux: { target: Target[]; artifactName: string; icon: string; category: string; executableArgs?: string[]; extraResources: Resource[] };
  };
};
const linux = pkg.build.linux;

/** electron-builder's artifactName macros, as it expands them for one target. */
function expand(pattern: string, macros: Record<string, string>): string {
  return pattern.replace(/\$\{(\w+)\}/g, (_, name: string) => macros[name] ?? `\${${name}}`);
}

describe("the Linux desktop package", () => {
  it("is an x64 AppImage only (arm64 is not built yet)", () => {
    expect(linux.target).toEqual([{ target: "AppImage", arch: ["x64"] }]);
    expect(linux.category).toBe("Development");
    expect(linux.icon).toBe("../public/icon.png");
  });

  // For an AppImage electron-builder spells ${arch} x86_64, so the shared
  // pattern would name it ...-linux-x86_64.AppImage. The Linux block names the
  // arch itself, like every other platform's package (-win-x64, -mac-arm64).
  it("is named the way the update feed and the installer name it", () => {
    const macros = { version: pkg.version, os: "linux", arch: "x86_64", ext: "AppImage" };
    expect(expand(pkg.build.artifactName, { ...macros, os: "win", arch: "x64", ext: "exe" }))
      .toBe(`Local-Agent-X-Desktop-${pkg.version}-win-x64.exe`);
    expect(expand(linux.artifactName, macros)).toBe(`Local-Agent-X-Desktop-${pkg.version}-linux-x64.AppImage`);
  });

  it("ships every binary the macOS app ships that exists for Linux, at the same place", () => {
    const macOnly = new Set(["native/dist-bin/LaxSpeech.app"]);
    const expected = pkg.build.mac.extraResources.filter((resource) => !macOnly.has(resource.from));
    expect(linux.extraResources).toEqual(expected);
    expect(linux.extraResources.map((resource) => resource.to)).toEqual(["rg", "ffmpeg", "ffprobe", "whisper-tiny-en"]);
  });

  // electron-builder writes `AppRun --no-sandbox %U` into the AppImage's
  // desktop entry unless executableArgs is set. The app always runs with
  // Chromium's sandbox. `--` ends the switches, so a file or URL the desktop
  // hands over cannot be read as a Chromium switch.
  it("never launches without the Chromium sandbox", () => {
    expect(linux.executableArgs).toEqual(["--"]);
    expect(JSON.stringify(pkg)).not.toContain("no-sandbox");
  });

  it("stages ripgrep, ffmpeg and whisper on Linux, has no speech helper, and rebuilds node-pty for Electron", () => {
    const native = pkg.scripts["build:native"];
    expect(native).toContain("p==='linux'?'npm run build:native:linux'");
    for (const step of ["build:native:whisper", "build:native:ripgrep", "build:native:ffmpeg"]) {
      expect(native).toContain(`npm run ${step}`);
    }
    expect(pkg.scripts["build:native:linux"]).toBe("node native/linux/rebuild-pty.mjs");
    // node-pty ships no Linux prebuild, so npm ci compiles it against the
    // installing Node; the Linux step rebuilds it against Electron's headers.
    const step = readFileSync(join(__dirname, "..", "native", "linux", "rebuild-pty.mjs"), "utf-8");
    expect(step).toContain('execFileSync("npm", ["rebuild", "node-pty"]');
    expect(step).toContain('npm_config_runtime: "electron"');
    expect(step).toContain("npm_config_target: electronVersion");
    expect(step).toContain('npm_config_build_from_source: "true"');
    expect(step).toContain("no speech helper on linux");
  });
});
