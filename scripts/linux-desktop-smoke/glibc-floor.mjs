#!/usr/bin/env node
// The oldest glibc the Linux desktop app runs on, checked on what it ships.
// A binary needs the newest GLIBC_ (and libstdc++ GLIBCXX_) symbol version it
// was linked against, and the dynamic loader refuses it on a system with an
// older one before any of its code runs. The build compiles node-pty's
// pty.node on the build machine, and ubuntu-latest moving to 26.04 made it
// need GLIBC_2.42: the app died at start on Ubuntu 24.04 (run 46554703410).
//
//   node glibc-floor.mjs <AppImage | directory>...
//
// An AppImage is extracted (it runs its own --appimage-extract) and checked
// whole, with the AppImage's runtime; a directory (desktop/release/linux-unpacked)
// is checked as it is. Every ELF file in it is read with `objdump -T`: the
// Electron binary and its .so files, pty.node, rg, ffmpeg, ffprobe and any
// other. Native modules sit in app.asar.unpacked, where electron-builder puts
// every .node file, never inside app.asar. It prints the newest version each
// file needs and exits 1 when any needs one above GLIBC_FLOOR.
import { spawnSync } from "node:child_process";
import { closeSync, existsSync, lstatSync, mkdtempSync, openSync, readSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The oldest supported distribution and what its glibc and libstdc++ provide.
 *  The AppImage is built and launch-tested on this runner image
 *  (.github/workflows/installer-rolling.yml), and docs/linux.md names it. */
export const GLIBC_FLOOR = Object.freeze({
  distro: "Ubuntu 24.04 LTS",
  runner: "ubuntu-24.04",
  versions: Object.freeze({ GLIBC: "2.39", GLIBCXX: "3.4.33" }),
});

/** Files the app cannot be without: a scan that finds none of them looked in
 *  the wrong place, and would pass having checked nothing. */
export const REQUIRED_ELF_FILES = Object.freeze([
  "local-agent-x-desktop",
  "resources/app.asar.unpacked/node_modules/node-pty/build/Release/pty.node",
  "resources/rg",
  "resources/ffmpeg",
  "resources/ffprobe",
]);

// An undefined (needed) dynamic symbol with a GLIBC_ or GLIBCXX_ version, as
// objdump -T prints it: "(GLIBC_2.34) forkpty", or without the parentheses
// in older binutils. Symbols a file defines itself are not needs.
const NEED = /\*UND\*\s+[0-9a-fA-F]+\s+\(?(GLIBCXX|GLIBC)_(\d+(?:\.\d+)*)\)?\s+(\S+)/;

/** The versioned glibc and libstdc++ symbols an objdump -T listing needs. */
export function parseVersionNeeds(listing) {
  const needs = [];
  for (const line of listing.split(/\r?\n/)) {
    const match = NEED.exec(line);
    if (match) needs.push({ family: match[1], version: match[2], symbol: match[3] });
  }
  return needs;
}

/** Orders symbol versions (GLIBC_2.2.5, GLIBCXX_3.4.33) numerically, with any
 *  number of parts: 2.9 < 2.34 < 2.42. */
export function compareSymbolVersions(a, b) {
  const left = a.split(".").map(Number);
  const right = b.split(".").map(Number);
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff !== 0) return Math.sign(diff);
  }
  return 0;
}

/** The newest version needed per family, with the symbols that need it. */
export function newestNeeds(needs) {
  const newest = new Map();
  for (const need of needs) {
    const seen = newest.get(need.family);
    const order = seen ? compareSymbolVersions(need.version, seen.version) : 1;
    if (order > 0) newest.set(need.family, { version: need.version, symbols: [need.symbol] });
    else if (order === 0 && !seen.symbols.includes(need.symbol)) seen.symbols.push(need.symbol);
  }
  return newest;
}

/** Every need above the floor, one entry per family and version, newest first. */
export function needsAboveFloor(needs, floor = GLIBC_FLOOR.versions) {
  const above = new Map();
  for (const need of needs) {
    const limit = floor[need.family];
    if (!limit || compareSymbolVersions(need.version, limit) <= 0) continue;
    const key = `${need.family}_${need.version}`;
    const entry = above.get(key) ?? { family: need.family, version: need.version, symbols: [] };
    if (!entry.symbols.includes(need.symbol)) entry.symbols.push(need.symbol);
    above.set(key, entry);
  }
  return [...above.values()].sort((a, b) => a.family.localeCompare(b.family) || compareSymbolVersions(b.version, a.version));
}

/** One file's line in the report: the newest of each family, or none. */
export function describeNeeds(needs) {
  const newest = newestNeeds(needs);
  if (newest.size === 0) return "no versioned glibc symbols (static, or no libc calls)";
  return ["GLIBC", "GLIBCXX"]
    .filter((family) => newest.has(family))
    .map((family) => {
      const { version, symbols } = newest.get(family);
      return `${family}_${version} (${symbols.slice(0, 3).join(", ")}${symbols.length > 3 ? ", ..." : ""})`;
    })
    .join("  ");
}

/** The verdict over every file's listing: report lines, and an error per file
 *  that needs more than the floor, saying which symbols and what the floor is. */
export function judgeFloor(files, floor = GLIBC_FLOOR) {
  const lines = [];
  const errors = [];
  for (const { path, listing } of files) {
    const needs = parseVersionNeeds(listing);
    lines.push(`${path}: ${describeNeeds(needs)}`);
    for (const { family, version, symbols } of needsAboveFloor(needs, floor.versions)) {
      errors.push(
        `${path} needs ${family}_${version} (${symbols.join(", ")}), above ${family}_${floor.versions[family]}, `
          + `the floor of ${floor.distro}: it would not load there. Build it on ${floor.runner}, not a newer image.`,
      );
    }
  }
  return { lines, errors };
}

/** True when the bytes start with the ELF magic number. */
export function isElf(bytes) {
  return bytes.length >= 4 && bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46;
}

function startsWithElf(path) {
  const fd = openSync(path, "r");
  try {
    const head = Buffer.alloc(4);
    return isElf(head.subarray(0, readSync(fd, head, 0, 4, 0)));
  } finally {
    closeSync(fd);
  }
}

/** Every ELF regular file under `root`. Symlinks are skipped: what they point
 *  to inside the tree is checked as itself. */
export function elfFilesUnder(root) {
  const found = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && lstatSync(path).size >= 4 && startsWithElf(path)) found.push(path);
    }
  };
  walk(root);
  return found.sort();
}

/** objdump -T's listing of a file; a static binary has no dynamic symbols. */
function dynamicSymbols(path) {
  const run = spawnSync("objdump", ["-T", "-w", path], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (run.error) throw new Error(`objdump could not run (${run.error.message}); install binutils.`);
  if (run.status !== 0 && !/not a dynamic object/.test(run.stderr)) {
    throw new Error(`objdump -T ${path} failed: ${run.stderr.trim()}`);
  }
  return run.stdout;
}

function extractAppImage(appImage, into) {
  const run = spawnSync(resolve(appImage), ["--appimage-extract"], { cwd: into, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const root = join(into, "squashfs-root");
  if (run.status !== 0 || !existsSync(root)) {
    throw new Error(`${appImage} --appimage-extract failed: ${(run.stderr || run.error?.message || "").trim()}`);
  }
  return root;
}

function main(targets) {
  if (targets.length === 0) throw new Error("usage: node glibc-floor.mjs <AppImage | directory>...");
  const scratch = mkdtempSync(join(tmpdir(), "lax-glibc-floor-"));
  try {
    const files = [];
    for (const [index, target] of targets.entries()) {
      const isDir = lstatSync(target).isDirectory();
      const root = isDir ? target : extractAppImage(target, mkdtempSync(join(scratch, `${index}-`)));
      const elfs = elfFilesUnder(root);
      const missing = REQUIRED_ELF_FILES.filter((file) => !elfs.includes(join(root, file)));
      if (missing.length) throw new Error(`${target} has no ${missing.join(", ")}: is it the Linux desktop app?`);
      if (!isDir) files.push({ path: target, listing: dynamicSymbols(target) });
      for (const elf of elfs) files.push({ path: `${target}: ${relative(root, elf)}`, listing: dynamicSymbols(elf) });
    }
    const { lines, errors } = judgeFloor(files);
    console.log(`glibc floor: GLIBC_${GLIBC_FLOOR.versions.GLIBC}, GLIBCXX_${GLIBC_FLOOR.versions.GLIBCXX} (${GLIBC_FLOOR.distro}); ${files.length} ELF files`);
    for (const line of lines) console.log(`  ${line}`);
    for (const error of errors) console.log(`::error title=Above the glibc floor::${error}`);
    return errors.length === 0 ? 0 : 1;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
