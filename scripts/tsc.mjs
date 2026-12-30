// The runtime compile (package.json `build:runtime`): TypeScript's compiler,
// run in this process, so the heap `node --max-old-space-size` gives this
// script is the compiler's (test/build-runtime-heap.test.ts). Arguments pass
// through to tsc.
//
// TypeScript is found the way node finds any package, walking up from here.
// A git worktree has no node_modules of its own and borrows the checkout's
// above it; a script line naming node_modules/typescript by path failed
// every build there with "Cannot find module".
//
// On a downloaded install the compile leaves out source files its version
// removed (lib/leftover-sources.mjs), through a config that extends the
// repo's own and is gone when the compile ends.

import { rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { leftoverSources } from "./lib/leftover-sources.mjs";

const leftovers = process.argv.length === 2 ? leftoverSources(process.cwd()) : [];
if (leftovers.length > 0) {
  const config = "tsconfig.without-leftovers.json";
  writeFileSync(config, JSON.stringify({ extends: "./tsconfig.json", exclude: ["node_modules", "dist", ...leftovers] }));
  process.on("exit", () => rmSync(config, { force: true }));
  process.argv.push("-p", config);
  console.log(`[tsc] leaving out ${leftovers.length} source file(s) this version removed`);
}

createRequire(import.meta.url)("typescript/lib/tsc.js");
