#!/usr/bin/env node
// Linux native step of `npm run build` (build:native picks it by platform).
//
// There is no Linux speech helper: the renderer's speech path is used, as on
// any platform without one (native-speech.ts).
//
// node-pty ships prebuilt binaries for macOS and Windows only, so on Linux
// `npm ci` compiles it against the Node that ran the install. This rebuilds it
// against the Electron the app ships, with npm's own Electron settings
// (electronjs.org/docs/latest/tutorial/using-native-node-modules, "Using
// npm"), so the packaged app never loads a binary built for another runtime.
// electron-builder's install-app-deps cannot do it: the node-abi it pins does
// not know Electron 43 and stops the build.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

if (process.platform !== "linux") {
  throw new Error(`rebuild-pty.mjs is the Linux native step; this is ${process.platform}.`);
}

const desktopDir = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const electronVersion = JSON.parse(readFileSync(join(desktopDir, "node_modules", "electron", "package.json"), "utf-8")).version;

console.log("[native-speech] no speech helper on linux; the renderer's speech path is used");
console.log(`[node-pty] rebuilding against Electron ${electronVersion} headers (${process.arch})`);
execFileSync("npm", ["rebuild", "node-pty"], {
  cwd: desktopDir,
  stdio: "inherit",
  env: {
    ...process.env,
    npm_config_runtime: "electron",
    npm_config_target: electronVersion,
    npm_config_disturl: "https://electronjs.org/headers",
    npm_config_arch: process.arch,
    npm_config_target_arch: process.arch,
    npm_config_build_from_source: "true",
  },
});
