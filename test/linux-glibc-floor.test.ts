// The Linux desktop app's glibc floor (scripts/linux-desktop-smoke/glibc-floor.mjs).
// pty.node compiled on ubuntu-latest after it moved to 26.04 needed
// GLIBC_2.42, and the AppImage died at start on Ubuntu 24.04 (run
// 46554703410). The fixtures are real `objdump -T` listings: pty.node built
// on 26.04 and on 24.04 against the same Electron headers, the static rg and
// ffprobe, and an excerpt of the Electron binary's.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

import {
  GLIBC_FLOOR,
  REQUIRED_ELF_FILES,
  compareSymbolVersions,
  describeNeeds,
  isElf,
  judgeFloor,
  needsAboveFloor,
  newestNeeds,
  parseVersionNeeds,
} from "../scripts/linux-desktop-smoke/glibc-floor.mjs";

const listing = (name: string): string => readFileSync(resolve("test/fixtures/linux-glibc-floor", name), "utf8");
const PTY_26 = listing("pty-built-on-ubuntu-26.04.objdump.txt");
const PTY_24 = listing("pty-built-on-ubuntu-24.04.objdump.txt");

describe("reading what a binary needs from its objdump -T listing", () => {
  it("takes the versioned glibc and libstdc++ symbols it needs, and nothing it defines or leaves unversioned", () => {
    const needs = parseVersionNeeds([
      "0000000000000000      DF *UND*\t0000000000000000 (GLIBC_2.34) forkpty",
      "0000000000000000  w   DF *UND*\t0000000000000000 (GLIBC_2.2.5) __cxa_finalize",
      "0000000000000000      DF *UND*\t0000000000000000 (GLIBCXX_3.4.22) _ZNSt6thread6_StateD2Ev",
      // Older binutils print the version without parentheses.
      "0000000000000000      DF *UND*  0000000000000000  GLIBC_2.17  clock_gettime",
      "0000000000000000      D  *UND*\t0000000000000000              napi_create_object",
      "0000000000001234 g    DF .text\t0000000000000010  GLIBC_2.40  defined_here",
      "0000000000000000      DF *UND*\t0000000000000000 (GLIBC_PRIVATE) _dl_private",
    ].join("\r\n"));
    expect(needs).toEqual([
      { family: "GLIBC", version: "2.34", symbol: "forkpty" },
      { family: "GLIBC", version: "2.2.5", symbol: "__cxa_finalize" },
      { family: "GLIBCXX", version: "3.4.22", symbol: "_ZNSt6thread6_StateD2Ev" },
      { family: "GLIBC", version: "2.17", symbol: "clock_gettime" },
    ]);
  });

  it("orders versions as numbers, not text", () => {
    expect(compareSymbolVersions("2.9", "2.34")).toBe(-1);
    expect(compareSymbolVersions("2.42", "2.39")).toBe(1);
    expect(compareSymbolVersions("2.2.5", "2.2")).toBe(1);
    expect(compareSymbolVersions("3.4.33", "3.4.33")).toBe(0);
  });

  it("finds GLIBC_2.42 in pty.node built on 26.04, from the new termios calls", () => {
    const newest = newestNeeds(parseVersionNeeds(PTY_26));
    expect(newest.get("GLIBC")).toEqual({ version: "2.42", symbols: ["cfsetospeed", "cfsetispeed"] });
    expect(newest.get("GLIBCXX")?.version).toBe("3.4.22");
  });

  it("finds GLIBC_2.34 in pty.node built on 24.04 from the same source", () => {
    expect(describeNeeds(parseVersionNeeds(PTY_24))).toMatch(/^GLIBC_2\.34 \(openpty, forkpty\) {2}GLIBCXX_3\.4\.22 /);
  });

  it("reads static binaries, whichever way objdump says so, as needing nothing", () => {
    for (const name of ["rg-static-pie.objdump.txt", "ffprobe-static.objdump.txt"]) {
      expect(parseVersionNeeds(listing(name)), name).toEqual([]);
      expect(describeNeeds([])).toContain("no versioned glibc symbols");
    }
  });

  it("knows an ELF file by its magic number", () => {
    expect(isElf(Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2]))).toBe(true);
    expect(isElf(Buffer.from("#!/bin/sh"))).toBe(false);
    expect(isElf(Buffer.from([0x7f, 0x45]))).toBe(false);
  });
});

describe("the floor", () => {
  it("is Ubuntu 24.04's glibc 2.39 and libstdc++ GLIBCXX_3.4.33", () => {
    expect(GLIBC_FLOOR).toEqual({ distro: "Ubuntu 24.04 LTS", runner: "ubuntu-24.04", versions: { GLIBC: "2.39", GLIBCXX: "3.4.33" } });
  });

  it("fails pty.node built on 26.04, naming the symbols, the floor and the image to build on", () => {
    const { lines, errors } = judgeFloor([
      { path: "app: resources/app.asar.unpacked/node_modules/node-pty/build/Release/pty.node", listing: PTY_26 },
      { path: "app: resources/rg", listing: listing("rg-static-pie.objdump.txt") },
    ]);
    expect(lines).toHaveLength(2);
    expect(errors).toEqual([
      "app: resources/app.asar.unpacked/node_modules/node-pty/build/Release/pty.node needs GLIBC_2.42 (cfsetospeed, cfsetispeed), "
        + "above GLIBC_2.39, the floor of Ubuntu 24.04 LTS: it would not load there. Build it on ubuntu-24.04, not a newer image.",
    ]);
  });

  it("passes what the app ships when it is built on 24.04", () => {
    const { errors } = judgeFloor([
      { path: "pty.node", listing: PTY_24 },
      { path: "local-agent-x-desktop", listing: listing("electron-excerpt.objdump.txt") },
      { path: "rg", listing: listing("rg-static-pie.objdump.txt") },
      { path: "ffprobe", listing: listing("ffprobe-static.objdump.txt") },
    ]);
    expect(errors).toEqual([]);
    expect(describeNeeds(parseVersionNeeds(listing("electron-excerpt.objdump.txt")))).toMatch(/^GLIBC_2\.25 \(getrandom\)/);
  });

  it("holds libstdc++ to its floor too, listing each version above it once", () => {
    const needs = parseVersionNeeds([
      "0 DF *UND*\t0 (GLIBCXX_3.4.34) _ZNSt8ios_base4InitC1Ev",
      "0 DF *UND*\t0 (GLIBCXX_3.4.34) _ZNSt8ios_base4InitC1Ev",
      "0 DF *UND*\t0 (GLIBCXX_3.4.33) _ZSt21ios_base_library_initv",
      "0 DF *UND*\t0 (GLIBC_2.40) newer_call",
      "0 DF *UND*\t0 (GLIBC_2.41) newest_call",
    ].join("\n"));
    expect(needsAboveFloor(needs)).toEqual([
      { family: "GLIBC", version: "2.41", symbols: ["newest_call"] },
      { family: "GLIBC", version: "2.40", symbols: ["newer_call"] },
      { family: "GLIBCXX", version: "3.4.34", symbols: ["_ZNSt8ios_base4InitC1Ev"] },
    ]);
  });

  it("requires the app's own binaries, so a scan of the wrong folder cannot pass empty", () => {
    expect(REQUIRED_ELF_FILES).toEqual([
      "local-agent-x-desktop",
      "resources/app.asar.unpacked/node_modules/node-pty/build/Release/pty.node",
      "resources/rg",
      "resources/ffmpeg",
      "resources/ffprobe",
    ]);
  });
});

describe("where the floor is held", () => {
  const workflow = readFileSync(resolve(".github/workflows/installer-rolling.yml"), "utf8").replace(/\r\n/g, "\n");
  const start = workflow.indexOf("\n  build-linux-rolling:\n");
  const build = workflow.slice(start, start + 1 + workflow.slice(start + 1).search(/\n  [a-z][a-z-]*:\n/));

  it("builds the AppImage on the floor's own image", () => {
    expect(build).toContain(`\n    runs-on: ${GLIBC_FLOOR.runner}\n`);
  });

  it("checks the AppImage after packaging and its checks, before launching or uploading it", () => {
    const order = [
      "npx --no-install electron-builder --linux AppImage",
      "- name: Verify the Linux desktop package before publishing metadata",
      "- name: Check every binary in the AppImage loads on the oldest supported glibc",
      'node scripts/linux-desktop-smoke/glibc-floor.mjs "desktop/release/Local-Agent-X-Desktop-${VERSION}-linux-x64.AppImage"',
      "- name: Smoke-launch the AppImage with Chromium's sandbox on",
      "uses: actions/upload-artifact@",
    ].map((text) => {
      const at = build.indexOf(text);
      expect(at, text).toBeGreaterThanOrEqual(0);
      return at;
    });
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it("is the floor docs/linux.md tells users", () => {
    const docs = readFileSync(resolve("docs/linux.md"), "utf8");
    expect(docs).toContain(`**glibc ${GLIBC_FLOOR.versions.GLIBC} or newer**`);
    expect(docs).toContain(`${GLIBC_FLOOR.distro} is the oldest`);
  });
});
